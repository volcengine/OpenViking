# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Exercise replay reconciliation through the SDK transport and persisted cursor."""

import json
from contextlib import closing

import httpx
import pytest

from openviking import AsyncHTTPClient
from openviking.ingest.cursor_store import CursorStore
from openviking.ingest.models import BYTE_OFFSET, Cursor, SessionRef
from openviking.ingest.replay import ConversationReplayClient, SessionReplayer


@pytest.mark.parametrize(
    ("post_commit_session", "reconciled"),
    [
        pytest.param({"pending_tokens": 0}, True, id="drained"),
        pytest.param({"pending_tokens": 500}, False, id="still-pending"),
        pytest.param({}, False, id="missing-count"),
        pytest.param({"pending_tokens": False}, False, id="invalid-count"),
    ],
)
async def test_replay_commit_read_timeout_at_http_boundary(
    tmp_path, post_commit_session, reconciled
):
    harness = "claude_code"
    native_id = "s1"
    sid = "import__claude_code__s1"
    ref = SessionRef(harness=harness, native_session_id=native_id, locator="/f")
    before = Cursor.zero(BYTE_OFFSET)
    after = Cursor(BYTE_OFFSET, {"offset": 10})
    requests = []
    commit_error = httpx.ReadTimeout("commit response timed out")

    def handle(request):
        requests.append((request.method, request.url.path))
        if request.method == "POST":
            assert json.loads(request.content)["keep_recent_count"] == 2
            raise commit_error
        assert request.method == "GET"
        result = {"pending_tokens": 500} if len(requests) == 1 else post_commit_session
        return httpx.Response(200, json={"status": "ok", "result": result})

    sdk = AsyncHTTPClient(url="http://replay.test", timeout=1.0)
    with closing(CursorStore(tmp_path)) as store:
        store.set_pending(harness, native_id, sid, before, after, 1, 0)
        store.confirm_append(harness, native_id, after, 1)

    async with httpx.AsyncClient(
        base_url="http://replay.test", transport=httpx.MockTransport(handle)
    ) as http:
        sdk._http = http
        client = ConversationReplayClient(sdk)
        with closing(CursorStore(tmp_path)) as store:
            replay = SessionReplayer(client, store)
            if reconciled:
                assert await replay.commit_if_needed(harness, ref, keep_recent_count=2)
            else:
                with pytest.raises(httpx.ReadTimeout) as exc_info:
                    await replay.commit_if_needed(harness, ref, keep_recent_count=2)
                assert exc_info.value is commit_error
        with closing(CursorStore(tmp_path)) as store:
            row = store.get(harness, native_id)
            assert row is not None and row.cursor == after
            assert row.needs_commit == (not reconciled)
            if reconciled:
                assert not await SessionReplayer(client, store).commit_if_needed(
                    harness, ref
                )

    path = f"/api/v1/sessions/{sid}"
    assert requests == [("GET", path), ("POST", f"{path}/commit"), ("GET", path)]
