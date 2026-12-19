# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import httpx


async def test_default_scope_searches_other_peers_with_an_open_context(
    client: httpx.AsyncClient,
    service,
    monkeypatch,
):
    calls = []
    read_calls = []
    root = "viking://user/default"
    content = {
        f"{root}/memories/events/global.md": "Owner-wide release details.",
        f"{root}/peers/current/memories/events/current.md": "Current peer release details.",
        f"{root}/peers/other/memories/events/other.md": "Other peer release details.",
    }
    for uri, text in content.items():
        response = await client.post(
            "/api/v1/content/write",
            json={"uri": uri, "content": text, "mode": "create", "wait": True},
        )
        assert response.status_code == 200, response.text
        assert response.json()["result"]["vector_status"] == "complete"

    find = service.search.find
    read_visible = service.fs.read_visible

    async def observe_find(**kwargs):
        calls.append(kwargs)
        return await find(**kwargs)

    async def observe_read(uri, **kwargs):
        read_calls.append((uri, kwargs["ctx"]))
        return await read_visible(uri, **kwargs)

    monkeypatch.setattr(service.search, "find", observe_find)
    monkeypatch.setattr(service.fs, "read_visible", observe_read)
    payload = {
        "query": "peer memory",
        "quotas": {"events": 3, "entities": 0, "preferences": 0, "experiences": 0},
        "max_chars": 5000,
    }
    headers = {"X-OpenViking-Actor-Peer": "current"}
    response = await client.post("/api/v1/search/recall", headers=headers, json=payload)

    assert response.status_code == 200, response.text
    result = response.json()["result"]
    assert [entry["origin"] for entry in result["entries"]] == [
        "actor_peer",
        "self",
        "other_peer",
    ]
    peer_call = next(call for call in calls if call["target_uri"].endswith("/peers"))
    assert peer_call["ctx"].actor_peer_id is None
    other_read_ctx = next(ctx for uri, ctx in read_calls if uri.endswith("/other.md"))
    assert other_read_ctx.actor_peer_id is None

    assert {entry["uri"]: entry["text"] for entry in result["entries"]} == content

    calls.clear()
    read_calls.clear()
    restricted = await client.post(
        "/api/v1/search/recall", headers=headers, json={**payload, "peer_scope": "actor"}
    )
    assert restricted.status_code == 200, restricted.text
    entries = restricted.json()["result"]["entries"]
    assert [entry["origin"] for entry in entries] == ["actor_peer", "self"]
    assert {entry["uri"]: entry["text"] for entry in entries} == {
        uri: text for uri, text in content.items() if "/peers/other/" not in uri
    }
    assert all(not call["target_uri"].endswith("/peers") for call in calls)
    assert all(not uri.endswith("/other.md") for uri, _ in read_calls)
