# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Exercise the real SDK and connection pool against scripted HTTP/1.1 responses."""

import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread

import pytest

from openviking.ingest.replay import ConversationReplayClient
from openviking_cli.exceptions import UnavailableError

_ROUTE = {"status": "error", "error": {"code": "NOT_FOUND", "message": "Not Found"}}
_MISSING = {"status": "error", "error": {"code": "NOT_FOUND", "message": "Session s not found"}}
_OK = {"status": "ok", "result": {"session_id": "s"}}


@pytest.fixture
async def replay_server(monkeypatch, tmp_path):
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    monkeypatch.setenv("HOME", str(tmp_path))
    replies = []
    requests = []

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_GET(self):
            body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
            requests.append((self.client_address, self.command, self.path, body))
            reply = replies.pop(0)
            data = json.dumps(reply).encode()
            self.send_response(404 if reply["status"] == "error" else 200)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(data)

        do_POST = do_GET

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, args=(0.02,), daemon=True)
        thread.start()
        try:
            client = await ConversationReplayClient.create(
                url=f"http://127.0.0.1:{server.server_port}"
            )
            try:
                yield client, replies, requests
            finally:
                await client.close()
        finally:
            server.shutdown()
            thread.join()


async def test_reused_connection_route_miss_replays_create_once(replay_server):
    client, replies, requests = replay_server
    replies.extend([_MISSING, _ROUTE, _OK])
    assert await client.ensure_session("s") == _OK["result"]
    lookup, create, retry = requests
    assert lookup[0] == create[0] != retry[0]
    assert create[1:] == retry[1:]
    assert create[1] == "POST"
    assert json.loads(create[3])["session_id"] == "s"


async def test_persistent_route_miss_does_not_mean_missing_session(replay_server):
    client, replies, requests = replay_server
    replies.extend([_OK, _ROUTE, _ROUTE])
    await client.ensure_session("s")
    with pytest.raises(UnavailableError):
        await client.ensure_session("s")
    assert [request[1] for request in requests] == ["GET", "GET", "GET"]


async def test_first_request_route_miss_cannot_zero_message_count(replay_server):
    client, replies, requests = replay_server
    replies.append(_ROUTE)
    with pytest.raises(UnavailableError):
        await client.message_count("s")
    assert len(requests) == 1


async def test_missing_session_on_reused_connection_still_creates_in_place(replay_server):
    client, replies, requests = replay_server
    replies.extend([_OK, _MISSING, _OK])
    await client.ensure_session("existing")
    await client.ensure_session("s")
    assert [request[1] for request in requests] == ["GET", "GET", "POST"]
    assert len({request[0] for request in requests}) == 1


async def test_reused_connection_route_miss_recovers_batch_and_commit(replay_server):
    client, replies, requests = replay_server
    replies.extend([_OK, _ROUTE, {"status": "ok", "result": {"added": 1}}, _ROUTE, _OK])
    await client.ensure_session("s")
    assert await client.append("s", [{"role": "user", "content": "hello"}]) == 1
    await client.commit("s")
    lookup, batch, batch_retry, commit, commit_retry = requests
    assert lookup[0] == batch[0] == commit[0]
    for original, retry in [(batch, batch_retry), (commit, commit_retry)]:
        assert original[0] != retry[0]
        assert original[1:] == retry[1:]
