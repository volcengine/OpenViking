# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import httpx

from openviking.server.identity import RequestContext, Role
from openviking_cli.retrieve import ContextType, MatchedContext
from tests.utils.mock_context import patch_context_search


class _FakeFindResult:
    def __init__(self, memories):
        self.memories = memories


def _memory(uri: str, score: float = 0.9, abstract: str = ""):
    return MatchedContext(
        uri=uri,
        context_type=ContextType.MEMORY,
        level=2,
        score=score,
        abstract=abstract,
        category=uri.split("/memories/", 1)[-1].split("/", 1)[0],
    )


def _self_memory_target(target_uri: str) -> bool:
    return target_uri.endswith("/memories/events") and "/peers/" not in target_uri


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
    seed_ctx = RequestContext(user=service.user, role=Role.ROOT)
    for uri, text in content.items():
        await service.viking_fs.write_file(uri, text, ctx=seed_ctx)
    read_visible = service.fs.read_visible

    async def fake_find(**kwargs):
        calls.append(kwargs)
        raw = kwargs["target_uri"]
        hits = []
        for target_uri in raw if isinstance(raw, list) else [raw]:
            if _self_memory_target(target_uri):
                hits.append(_memory(f"{target_uri}/global.md", 0.8, "global"))
            elif target_uri.endswith("/peers/current/memories/events"):
                hits.append(_memory(f"{target_uri}/current.md", 0.91, "current"))
            elif target_uri.endswith("/peers"):
                hits.append(_memory(f"{target_uri}/other/memories/events/other.md", 0.89, "other"))
        return _FakeFindResult(hits)

    async def observe_read(uri, **kwargs):
        read_calls.append((uri, kwargs["ctx"]))
        return await read_visible(uri, **kwargs)

    patch_context_search(monkeypatch, service, find=fake_find)
    monkeypatch.setattr(service.fs, "read_visible", observe_read)
    payload = {
        "query": "peer memory",
        "mode": "context",
        "quotas": {"events": 3, "entities": 0, "preferences": 0, "experiences": 0},
        "max_tokens": 1250,
    }
    headers = {"X-OpenViking-Actor-Peer": "current"}
    response = await client.post("/api/v1/search/search", headers=headers, json=payload)

    assert response.status_code == 200
    result = response.json()["result"]
    assert [entry["origin"] for entry in result["entries"]] == [
        "actor_peer",
        "self",
        "other_peer",
    ]

    def _targets(call):
        t = call["target_uri"]
        return t if isinstance(t, list) else [t]

    peer_call = next(c for c in calls if any(t.endswith("/peers") for t in _targets(c)))
    assert peer_call["ctx"].actor_peer_id is None
    other_read_ctx = next(ctx for uri, ctx in read_calls if uri.endswith("/other.md"))
    assert other_read_ctx.actor_peer_id is None

    assert {entry["uri"]: entry["text"] for entry in result["entries"]} == content

    calls.clear()
    read_calls.clear()
    restricted = await client.post(
        "/api/v1/search/search", headers=headers, json={**payload, "peer_scope": "actor"}
    )
    assert restricted.status_code == 200, restricted.text
    entries = restricted.json()["result"]["entries"]
    assert [entry["origin"] for entry in entries] == ["actor_peer", "self"]
    assert all(not any(t.endswith("/peers") for t in _targets(c)) for c in calls)
    assert all(not uri.endswith("/other.md") for uri, _ in read_calls)
