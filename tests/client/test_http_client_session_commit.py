import json
from typing import Any

import httpx
import pytest

from openviking_cli.client.http import AsyncHTTPClient
from openviking_cli.client.sync_http import SyncHTTPClient


@pytest.mark.parametrize("sync", [False, True], ids=["async-positional", "sync-compression"])
async def test_legacy_commit_preserves_positional_telemetry_and_optional_budgets(
    sync, monkeypatch, tmp_path
):
    monkeypatch.setenv("OPENVIKING_CLI_CONFIG_FILE", str(tmp_path / "missing.conf"))
    requests = []
    result = {"task_id": "task-1"}

    def handle(request):
        requests.append(request)
        return httpx.Response(200, json={"status": "ok", "result": result})

    client = (SyncHTTPClient if sync else AsyncHTTPClient)(url="http://localhost:1933")
    async_client = client._async_client if isinstance(client, SyncHTTPClient) else client
    async_client._http = httpx.AsyncClient(
        base_url="http://localhost:1933", transport=httpx.MockTransport(handle)
    )
    expected: dict[str, object] = {"telemetry": True, "keep_recent_count": 0}
    if isinstance(client, SyncHTTPClient):
        budgets: dict[str, Any] = {
            "enable_working_memory": True,
            "retention_mode": "turn_budget",
            "keep_recent_turn_count": 3,
            "retained_message_token_budget": 12_000,
            "min_raw_tail_steps": 1,
            "session_window_context": 8192,
            "summary_token_ratio": 0.25,
            "retained_token_ratio": 0.05,
            "reasoning_effort": "low",
        }
        expected.update(budgets)
        try:
            assert client.commit_session("session-1", True, **budgets) == result
        finally:
            client.close()
    else:
        try:
            assert await client.commit_session("session-1", True) == result
        finally:
            await client.close()

    (request,) = requests
    assert request.method == "POST"
    assert request.url.path == "/api/v1/sessions/session-1/commit"
    assert json.loads(request.content) == expected


def _mock_client(sync, monkeypatch, tmp_path, requests):
    monkeypatch.setenv("OPENVIKING_CLI_CONFIG_FILE", str(tmp_path / "missing.conf"))

    def handle(request):
        requests.append(json.loads(request.content))
        return httpx.Response(200, json={"status": "ok", "result": {"task_id": "task-1"}})

    client = (SyncHTTPClient if sync else AsyncHTTPClient)(url="http://localhost:1933")
    async_client = client._async_client if isinstance(client, SyncHTTPClient) else client
    async_client._http = httpx.AsyncClient(
        base_url="http://localhost:1933", transport=httpx.MockTransport(handle)
    )
    return client


@pytest.mark.parametrize("sync", [False, True], ids=["async", "sync"])
async def test_session_commit_accepts_sdk_options(sync, monkeypatch, tmp_path):
    requests: list[dict[str, Any]] = []
    client = _mock_client(sync, monkeypatch, tmp_path, requests)
    session = client.session("session-1")
    options: Any = {
        "retention_mode": "turn_budget",
        "keep_recent_turn_count": 3,
        "event_tags": ["team=core"],
        "telemetry": True,
    }
    sdk_payload = {
        "keep_recent_count": 2,
        "retention_mode": "turn_budget",
        "keep_recent_turn_count": 3,
        "telemetry": True,
        "extraction_metadata": {"event": {"tags": ["team=core"]}},
    }
    expected = [{"keep_recent_count": 0, "telemetry": False}, sdk_payload, {"keep_recent_count": 0}]
    if isinstance(client, SyncHTTPClient):
        try:
            session.commit()
            session.commit(keep_recent_count=2, options=options)
            session.commit(options={})
            session.commit_async(keep_recent_count=1)
        finally:
            client.close()
        expected.append({"keep_recent_count": 1, "telemetry": False})
    else:
        try:
            await session.commit()
            await session.commit(keep_recent_count=2, options=options)
            await session.commit(options={})
        finally:
            await client.close()

    assert requests == expected


async def test_commit_session_rejects_options_mixed_with_legacy_arguments(monkeypatch, tmp_path):
    requests: list[dict[str, Any]] = []
    client = _mock_client(False, monkeypatch, tmp_path, requests)
    sync_client = _mock_client(True, monkeypatch, tmp_path, requests)
    mixed_calls: list[tuple[tuple[Any, ...], dict[str, Any]]] = [
        ((True,), {"options": {"telemetry": False}}),
        ((None,), {"options": {}}),
        ((), {"event_tags": [], "options": {}}),
    ]
    try:
        for args, kwargs in mixed_calls:
            with pytest.raises(ValueError, match="Cannot combine 'options'"):
                await client.commit_session("session-1", *args, **kwargs)
        with pytest.raises(ValueError, match="Cannot combine 'options'"):
            sync_client.commit_session("session-1", enable_working_memory=False, options={})
    finally:
        await client.close()
        sync_client.close()

    assert requests == []
