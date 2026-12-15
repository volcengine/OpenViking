# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""The packaged wiki Skill's write script: one page, and many pages in one request."""

import http.server
import json
import os
import subprocess
import sys
import threading
from pathlib import Path

import pytest

SCRIPT = (
    Path(__file__).resolve().parents[2]
    / "openviking"
    / "system_assets"
    / "compile"
    / "example-skills"
    / "llm-wiki"
    / "scripts"
    / "write_wiki.py"
)
WIKI = "viking://resources/wiki"
# Every page ends with one closed CONFLICTS_CONTENT comment; an empty one names no conflict.
PAGE = "---\ntype: concept\ntitle: Rules\n---\n# Rules\n\n<!-- CONFLICTS_CONTENT  -->\n"


class _BatchWrite(http.server.BaseHTTPRequestHandler):
    """The kernel's batch write endpoint, recording what the script sends."""

    requests: list[dict] = []
    conflicts: list[str] = []

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(length) or b"{}")
        _BatchWrite.requests.append({"path": self.path, "headers": self.headers, "body": body})
        uris = [operation["uri"] for operation in body["operations"]]
        conflicted = [uri for uri in uris if uri in _BatchWrite.conflicts]
        answer = {
            "created": [uri for uri in uris if uri not in conflicted],
            "updated": [],
            "unchanged": [],
            "conflicts": [{"uri": uri} for uri in conflicted],
        }
        payload = json.dumps(answer).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, *args):
        pass


@pytest.fixture
def server():
    _BatchWrite.requests, _BatchWrite.conflicts = [], []
    httpd = http.server.HTTPServer(("127.0.0.1", 0), _BatchWrite)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{httpd.server_port}"
    httpd.shutdown()


@pytest.fixture
def workspace(tmp_path):
    """A manifest of two pages and the CLI config of a compile sandbox."""
    for name, title in (("p1.md", "Rules"), ("p2.md", "Run")):
        (tmp_path / name).write_text(PAGE.replace("Rules", title), encoding="utf-8")
    (tmp_path / "manifest.json").write_text(
        json.dumps(
            {
                "root_uri": WIKI,
                "pages": [
                    {"path": "index.md", "file": "p1.md", "mode": "create"},
                    {"path": "method/run.md", "file": "p2.md", "mode": "replace"},
                ],
            }
        ),
        encoding="utf-8",
    )
    return tmp_path


def run(args, workspace, url, *, ov_dir=None):
    config = workspace / "ovcli.conf"
    config.write_text(
        json.dumps({"url": url, "api_key": "key-1", "account": "acct", "user": "alice"}), encoding="utf-8"
    )
    env = {**os.environ, "OPENVIKING_CLI_CONFIG_FILE": str(config)}
    if ov_dir is not None:
        env["PATH"] = f"{ov_dir}{os.pathsep}{env.get('PATH', '')}"
        env["OV_LOG"] = str(workspace / "ov.log")
    return subprocess.run(
        [sys.executable, str(SCRIPT), *args], capture_output=True, text=True, env=env, cwd=workspace
    )


def fake_ov(workspace):
    """An ov that answers every write with a receipt and records its arguments."""
    ov_dir = workspace / "bin"
    ov_dir.mkdir()
    ov = ov_dir / "ov"
    ov.write_text(
        '#!/bin/sh\nprintf "%s\\n" "$*" >> "$OV_LOG"\n'
        "echo '{\"ok\":true,\"result\":{\"content_updated\":true}}'\n",
        encoding="utf-8",
    )
    ov.chmod(0o755)
    return ov_dir


def test_a_batch_manifest_sends_every_page_in_one_request(workspace, server):
    result = run(["--batch-manifest", "manifest.json"], workspace, server)

    assert result.returncode == 0, result.stderr
    assert len(_BatchWrite.requests) == 1
    request = _BatchWrite.requests[0]
    assert request["path"] == "/api/v1/content/batch-write"
    # The request carries the identity the compile sandbox gives the CLI.
    assert request["headers"].get("X-API-Key") == "key-1"
    assert request["headers"].get("X-OpenViking-Account") == "acct"
    assert request["headers"].get("X-OpenViking-User") == "alice"
    operations = request["body"]["operations"]
    assert [(operation["uri"], operation["mode"]) for operation in operations] == [
        (f"{WIKI}/index.md", "create"),
        (f"{WIKI}/method/run.md", "replace"),
    ]
    assert operations[0]["tags"] == ["has_conflict=false", "conflict_num=0"]
    assert operations[0]["tag_mode"] == "append"
    # One receipt per page, in the form the compile reads back from a command.
    assert [json.loads(line) for line in result.stdout.splitlines()] == [
        {"uri": f"{WIKI}/index.md", "content_updated": True},
        {"uri": f"{WIKI}/method/run.md", "content_updated": True},
    ]


def test_a_page_the_batch_leaves_for_a_conflict_is_reported_and_fails_the_command(workspace, server):
    _BatchWrite.conflicts = [f"{WIKI}/method/run.md"]

    result = run(["--batch-manifest", "manifest.json"], workspace, server)

    assert result.returncode == 1
    assert [json.loads(line) for line in result.stdout.splitlines()] == [
        {"uri": f"{WIKI}/index.md", "content_updated": True},
        {"uri": f"{WIKI}/method/run.md", "content_updated": False, "conflict": True},
    ]


def test_without_the_batch_api_the_pages_are_written_one_by_one(workspace):
    # Nothing listens on this port: the batch request fails before anything is written.
    result = run(["--batch-manifest", "manifest.json"], workspace, "http://127.0.0.1:9", ov_dir=fake_ov(workspace))

    assert result.returncode == 0, result.stderr
    calls = (workspace / "ov.log").read_text(encoding="utf-8").splitlines()
    assert len(calls) == 2
    assert calls[0].startswith(f"write {WIKI}/index.md --mode create")
    assert "--tags has_conflict=false,conflict_num=0" in calls[0]


def test_one_page_still_takes_one_write(workspace):
    (workspace / "page.md").write_text(PAGE, encoding="utf-8")

    result = run([f"{WIKI}/index.md", "--from-file", "page.md"], workspace, "http://127.0.0.1:9", ov_dir=fake_ov(workspace))

    assert result.returncode == 0, result.stderr
    calls = (workspace / "ov.log").read_text(encoding="utf-8").splitlines()
    assert calls == [f"write {WIKI}/index.md --mode replace --processing-mode semantic_and_vectors --tags has_conflict=false,conflict_num=0 --tag-mode append --from-file page.md"]


def test_a_manifest_without_a_page_or_a_target_is_refused(workspace, server):
    (workspace / "empty.json").write_text(json.dumps({"root_uri": WIKI, "pages": []}), encoding="utf-8")

    result = run(["--batch-manifest", "empty.json"], workspace, server)

    assert result.returncode != 0
    assert "non-empty pages list" in result.stderr
    assert _BatchWrite.requests == []


def test_a_manifest_needs_a_file_and_no_target_uri(workspace, server):
    result = run(["--batch-manifest", "missing.json"], workspace, server)

    assert result.returncode != 0
    assert "takes a manifest file" in result.stderr
