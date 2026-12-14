# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import json

import httpx
import pytest

from openviking.server.identity import RequestContext, Role
from openviking_cli.retrieve import ContextType, FindResult, MatchedContext
from openviking_cli.session.user_id import UserIdentifier


class _FakeFindResult:
    def __init__(self, memories=None):
        self.memories = memories or []
        self.resources = []
        self.skills = []


def _memory(uri: str, score: float = 0.9, abstract: str = "", level: int = 2):
    return MatchedContext(
        uri=uri,
        context_type=ContextType.MEMORY,
        level=level,
        score=score,
        abstract=abstract,
        category=uri.split("/memories/", 1)[-1].split("/", 1)[0],
    )


async def test_context_mode_quotas_use_category_ownership_roots(
    client: httpx.AsyncClient,
    service,
    monkeypatch,
):
    targets = []
    skill_targets = []

    async def fake_find(**kwargs):
        targets.append(kwargs["target_uri"])
        return _FakeFindResult()

    async def fake_find_skills(**kwargs):
        skill_targets.append(kwargs["target_uri"])
        return _FakeFindResult()

    monkeypatch.setattr(service.search, "find", fake_find)
    monkeypatch.setattr(service.search, "find_skills", fake_find_skills)
    response = await client.post(
        "/api/v1/search/search",
        json={
            "query": "quota",
            "mode": "context",
            "quotas": {"events": 2, "skills": 1},
            "peer_scope": "actor",
        },
    )

    assert response.status_code == 200
    assert set(targets) == {"viking://user/default/memories/events"}
    assert skill_targets == [["viking://user/default/skills", "viking://agent/skills"]]
    assert response.json()["result"]["stats"]["quotas"] == {"events": 2, "skills": 1}


async def test_context_mode_forwards_keywords_to_every_internal_search(
    client: httpx.AsyncClient,
    service,
    monkeypatch,
):
    search_types = []
    capability_checks = []

    async def fake_ensure_keywords_search_supported(ctx):
        capability_checks.append(ctx)

    async def fake_find(**kwargs):
        search_types.append(("find", kwargs["search_type"]))
        return _FakeFindResult()

    async def fake_find_skills(**kwargs):
        search_types.append(("find_skills", kwargs["search_type"]))
        return _FakeFindResult()

    monkeypatch.setattr(service.search, "find", fake_find)
    monkeypatch.setattr(service.search, "find_skills", fake_find_skills)
    monkeypatch.setattr(
        service.search,
        "ensure_keywords_search_supported",
        fake_ensure_keywords_search_supported,
    )

    response = await client.post(
        "/api/v1/search/search",
        json={
            "query": "OAuth token",
            "search_type": "keywords",
            "mode": "context",
            "purpose": "coding",
            "peer_scope": "actor",
        },
    )

    assert response.status_code == 200
    assert search_types
    assert {search_type for _, search_type in search_types} == {"keywords"}
    assert {method for method, _ in search_types} == {"find", "find_skills"}
    assert len(capability_checks) == 1


async def test_coding_purpose_searches_all_domains_and_actor_resource(
    client: httpx.AsyncClient,
    service,
    monkeypatch,
):
    calls = []
    skill_targets = []

    async def fake_find(**kwargs):
        calls.append(kwargs)
        return _FakeFindResult()

    async def fake_find_skills(**kwargs):
        skill_targets.append(kwargs["target_uri"])
        return _FakeFindResult()

    monkeypatch.setattr(service.search, "find", fake_find)
    monkeypatch.setattr(service.search, "find_skills", fake_find_skills)
    response = await client.post(
        "/api/v1/search/search",
        headers={"X-OpenViking-Actor-Peer": "current"},
        json={
            "query": "release",
            "mode": "context",
            "purpose": "coding",
            "limit": 1,
            "peer_scope": "actor",
        },
    )

    assert response.status_code == 200
    targets = [call["target_uri"] for call in calls]
    assert any(target.endswith("/memories/events") for target in targets)
    assert any(target.endswith("/memories/entities") for target in targets)
    assert any(target.endswith("/memories/preferences") for target in targets)
    assert any(target.endswith("/memories/experiences") for target in targets)
    assert "viking://resources" in targets
    assert any(target.endswith("/peers/current/resources") for target in targets)
    assert skill_targets == [["viking://user/default/skills", "viking://agent/skills"]]
    assert response.json()["result"]["stats"]["quotas"] == {
        "events": 1,
        "entities": 2,
        "preferences": 1,
        "experiences": 1,
        "resources": 3,
        "skills": 2,
    }
    assert response.json()["result"]["stats"]["ignored"] == ["limit"]


async def test_context_and_list_default_limit_is_ten(
    client: httpx.AsyncClient,
    service,
    monkeypatch,
):
    hits = [
        _memory(f"viking://user/test_user/memories/events/{i}.md", 0.9 - i * 0.01, f"Entry {i}")
        for i in range(12)
    ]

    async def fake_find(*, limit, **kwargs):
        return FindResult(memories=hits[:limit], resources=[], skills=[])

    monkeypatch.setattr(service.search, "find", fake_find)
    monkeypatch.setattr(service.search, "search", fake_find)

    expected = [hit.uri for hit in hits[:10]]
    list_response = await client.post("/api/v1/search/search", json={"query": "defaults"})
    explicit = await client.post(
        "/api/v1/search/search", json={"query": "defaults", "mode": "list"}
    )
    assert list_response.status_code == 200, list_response.text
    assert explicit.status_code == 200, explicit.text
    listed = list_response.json()["result"]
    assert listed == explicit.json()["result"]
    assert [hit["uri"] for hit in listed["memories"]] == expected
    assert "rendered" not in listed

    context = await client.post(
        "/api/v1/search/search",
        json={"query": "defaults", "mode": "context", "peer_scope": "actor"},
    )
    assert context.status_code == 200, context.text
    assert [entry["uri"] for entry in context.json()["result"]["entries"]] == expected


async def test_context_and_list_parameter_domains_do_not_overlap(client: httpx.AsyncClient):
    list_response = await client.post(
        "/api/v1/search/search",
        json={"query": "hello", "max_tokens": 1000},
    )
    context_response = await client.post(
        "/api/v1/search/search",
        json={
            "query": "hello",
            "mode": "context",
            "target_uri": "viking://user/test_user",
        },
    )

    assert list_response.status_code == 400
    assert "mode='context'" in list_response.text
    assert context_response.status_code == 400
    assert "target_uri" in context_response.text


async def test_context_mode_rejects_a_request_list_mode_rejects(client: httpx.AsyncClient):
    list_response = await client.post("/api/v1/search/search", json={})
    context_response = await client.post("/api/v1/search/search", json={"mode": "context"})

    assert list_response.status_code == 400
    assert context_response.status_code == 400
    assert context_response.json()["error"]["code"] == "INVALID_ARGUMENT"


async def test_context_mode_degrades_a_retrieval_failure(
    client: httpx.AsyncClient,
    service,
    monkeypatch,
):
    ctx = RequestContext(user=service.user, role=Role.ROOT)
    entity = "viking://user/default/memories/entities/release.md"
    await service.viking_fs.write_file(entity, "Release details are still available.", ctx=ctx)

    async def retrieve(*, target_uri, **_kwargs):
        if target_uri.endswith("/events"):
            raise RuntimeError("events embedder unavailable")
        return _FakeFindResult([_memory(entity, 0.9, "Release details")])

    monkeypatch.setattr(service.search, "find", retrieve)
    response = await client.post(
        "/api/v1/search/search",
        json={
            "query": "release",
            "mode": "context",
            "peer_scope": "actor",
            "detail": "full",
            "quotas": {"events": 1, "entities": 1},
        },
    )

    assert response.status_code == 200, response.text
    result = response.json()["result"]
    assert [entry["uri"] for entry in result["entries"]] == [entity]
    assert result["entries"][0]["text"] == "Release details are still available."
    assert result["stats"]["retrieval_errors"] == ["RuntimeError: events embedder unavailable"]


async def test_context_mode_reads_real_agfs_content_and_sidecars(
    client: httpx.AsyncClient,
    service,
    monkeypatch,
):
    ctx = RequestContext(user=UserIdentifier.the_default_user("default"), role=Role.ROOT)
    root = "viking://user/default/memories"
    file_uri = f"{root}/events/launch.md"
    directory_uri = f"{root}/entities"
    await service.viking_fs.write_file(
        uri=file_uri,
        content=(
            "# Summary\nShipped the stdio MCP proxy.\n\n"
            "# 2026-07-14 ChatLog:\n"
            + ("chatter " * 400)
            + '\n\n<!-- MEMORY_FIELDS\n{"memory_type": "events"}\n-->'
        ),
        ctx=ctx,
    )
    await service.viking_fs.write_file(
        uri=f"{directory_uri}/.overview.md",
        content="Entities directory: projects, people and software.",
        ctx=ctx,
    )

    async def fake_find(**kwargs):
        del kwargs
        return _FakeFindResult(
            [
                _memory(file_uri, 0.62, "launch abstract"),
                _memory(f"{directory_uri}/.abstract.md", 0.44, "", level=0),
            ]
        )

    monkeypatch.setattr(service.search, "find", fake_find)
    response = await client.post(
        "/api/v1/search/search",
        json={"query": "what shipped", "mode": "context", "max_tokens": 1200},
    )

    assert response.status_code == 200
    result = response.json()["result"]
    assert [entry["category"] for entry in result["entries"]] == ["events", "entities"]
    assert result["stats"]["used_tokens"] <= 1200
    assert result["rendered"].count("<memory ") == 2
    by_uri = {entry["uri"]: entry for entry in result["entries"]}
    assert "Shipped the stdio MCP proxy." in by_uri[file_uri]["text"]
    assert "MEMORY_FIELDS" not in by_uri[file_uri]["text"]
    assert by_uri[directory_uri]["detail"] == "overview"
    assert by_uri[directory_uri]["text"] == "Entities directory: projects, people and software."


@pytest.mark.parametrize("dedup_turns", [1, 5])
async def test_context_mode_dedup_ledger_round_trips_through_agfs(
    client: httpx.AsyncClient,
    service,
    monkeypatch,
    dedup_turns,
):
    file_uri = "viking://user/default/memories/events/repeat.md"
    ctx = RequestContext(user=UserIdentifier.the_default_user("default"), role=Role.ROOT)
    await service.viking_fs.write_file(uri=file_uri, content="# Summary\nrepeated fact", ctx=ctx)

    async def fake_find(**kwargs):
        del kwargs
        return _FakeFindResult([_memory(file_uri, 0.7, "repeat abstract")])

    monkeypatch.setattr(service.search, "find", fake_find)
    create = await client.post("/api/v1/sessions", json={})
    session_id = create.json()["result"]["session_id"]
    payload = {
        "query": "repeat",
        "mode": "context",
        "session_id": session_id,
        "dedup_turns": dedup_turns,
        "query_expansion": "off",
    }

    first = await client.post("/api/v1/search/search", json=payload)
    assert [entry["uri"] for entry in first.json()["result"]["entries"]] == [file_uri]

    ledger_uri = f"viking://user/default/sessions/{session_id}/.recall_log.json"
    ledger = json.loads(await service.viking_fs.read_file(ledger_uri, ctx=ctx))
    assert file_uri in ledger["entries"]

    # The window counts recalls, not messages: a turn appending many messages
    # keeps the URI cooled for the next N recalls, and recall N+1 serves it again.
    for _ in range(dedup_turns):
        for i in range(6):
            await client.post(
                f"/api/v1/sessions/{session_id}/messages",
                json={"role": "user", "content": f"tool output {i}"},
            )
        cooled = await client.post("/api/v1/search/search", json=payload)
        assert cooled.json()["result"]["entries"] == []
        assert cooled.json()["result"]["stats"]["dedup"]["cooled"] == 1

    again = await client.post("/api/v1/search/search", json=payload)
    assert [entry["uri"] for entry in again.json()["result"]["entries"]] == [file_uri]


async def test_context_mode_first_recall_materializes_session_and_records_ledger(
    client: httpx.AsyncClient,
    service,
    monkeypatch,
):
    file_uri = "viking://user/default/memories/events/unknown-session.md"
    ctx = RequestContext(user=UserIdentifier.the_default_user("default"), role=Role.ROOT)
    await service.viking_fs.write_file(uri=file_uri, content="# Summary\nrecalled fact", ctx=ctx)

    async def fake_find(**kwargs):
        del kwargs
        return _FakeFindResult([_memory(file_uri, 0.7, "recall abstract")])

    monkeypatch.setattr(service.search, "find", fake_find)
    session_id = "context-before-capture"
    payload = {
        "query": "recall before capture",
        "mode": "context",
        "session_id": session_id,
        "dedup_turns": 3,
        "query_expansion": "off",
    }
    first = await client.post(
        "/api/v1/search/search",
        json=payload,
    )

    assert first.status_code == 200
    assert [entry["uri"] for entry in first.json()["result"]["entries"]] == [file_uri]
    assert first.json()["result"]["stats"]["dedup"]["status"] == "new"

    session_uri = f"viking://user/default/sessions/{session_id}"
    ledger_uri = f"{session_uri}/.recall_log.json"
    assert await service.viking_fs.exists(f"{session_uri}/messages.jsonl", ctx=ctx)
    assert await service.viking_fs.exists(f"{session_uri}/.meta.json", ctx=ctx)
    ledger = json.loads(await service.viking_fs.read_file(ledger_uri, ctx=ctx))
    assert file_uri in ledger["entries"]

    added = await client.post(
        f"/api/v1/sessions/{session_id}/messages",
        json={"role": "user", "content": "first captured message"},
    )
    assert added.status_code == 200
    messages = await service.viking_fs.read_file(f"{session_uri}/messages.jsonl", ctx=ctx)
    assert "first captured message" in messages
    persisted_ledger = json.loads(await service.viking_fs.read_file(ledger_uri, ctx=ctx))
    assert file_uri in persisted_ledger["entries"]

    second = await client.post("/api/v1/search/search", json=payload)
    assert second.status_code == 200
    assert second.json()["result"]["entries"] == []
    assert second.json()["result"]["stats"]["dedup"]["cooled"] == 1


async def test_context_mode_session_materialization_failure_stays_stateless(
    client: httpx.AsyncClient,
    service,
    monkeypatch,
):
    file_uri = "viking://user/default/memories/events/fail-open.md"
    session_id = "context-materialization-failure"
    ctx = RequestContext(user=UserIdentifier.the_default_user("default"), role=Role.ROOT)
    session_uri = f"viking://user/default/sessions/{session_id}"
    original_write_file = service.viking_fs.write_file
    failed_once = False

    async def fail_first_message_file(uri, content, **kwargs):
        nonlocal failed_once
        if uri == f"{session_uri}/messages.jsonl" and not failed_once:
            failed_once = True
            raise OSError("simulated session materialization failure")
        return await original_write_file(uri, content, **kwargs)

    async def fake_find(**kwargs):
        del kwargs
        return _FakeFindResult([_memory(file_uri, 0.7, "fail-open abstract")])

    monkeypatch.setattr(service.viking_fs, "write_file", fail_first_message_file)
    monkeypatch.setattr(service.search, "find", fake_find)
    response = await client.post(
        "/api/v1/search/search",
        json={
            "query": "recall despite session failure",
            "mode": "context",
            "session_id": session_id,
            "dedup_turns": 3,
            "query_expansion": "off",
        },
    )

    assert response.status_code == 200
    assert [entry["uri"] for entry in response.json()["result"]["entries"]] == [file_uri]
    assert response.json()["result"]["stats"]["dedup"]["status"] == "off"
    assert await service.viking_fs.exists(session_uri, ctx=ctx)
    assert not await service.viking_fs.exists(f"{session_uri}/messages.jsonl", ctx=ctx)
    assert not await service.viking_fs.exists(f"{session_uri}/.recall_log.json", ctx=ctx)

    added = await client.post(
        f"/api/v1/sessions/{session_id}/messages",
        json={"role": "user", "content": "capture repairs the partial session"},
    )
    assert added.status_code == 200
    messages = await service.viking_fs.read_file(f"{session_uri}/messages.jsonl", ctx=ctx)
    assert "capture repairs the partial session" in messages
    assert not await service.viking_fs.exists(f"{session_uri}/.recall_log.json", ctx=ctx)


@pytest.mark.parametrize("query_expansion", ["off", "auto"])
async def test_context_mode_without_dedup_does_not_materialize_a_missing_session(
    client: httpx.AsyncClient,
    service,
    monkeypatch,
    query_expansion,
):
    session_id = "context-without-dedup"
    ctx = RequestContext(user=UserIdentifier.the_default_user("default"), role=Role.ROOT)

    async def fake_find(**kwargs):
        del kwargs
        return _FakeFindResult()

    monkeypatch.setattr(service.search, "find", fake_find)
    response = await client.post(
        "/api/v1/search/search",
        json={
            "query": "stateless context request",
            "mode": "context",
            "session_id": session_id,
            "dedup_turns": 0,
            "query_expansion": query_expansion,
        },
    )

    assert response.status_code == 200
    assert response.json()["result"]["stats"]["dedup"]["status"] == "off"
    assert not await service.viking_fs.exists(
        f"viking://user/default/sessions/{session_id}",
        ctx=ctx,
    )


async def test_context_mode_extra_scope_searches_its_own_target(
    client: httpx.AsyncClient,
    service,
    monkeypatch,
):
    scope_target = "viking://resources/team-notes"
    finds = []

    async def fake_find(**kwargs):
        finds.append(kwargs)
        if kwargs["target_uri"] == scope_target:
            return _FakeFindResult(
                memories=[
                    MatchedContext(
                        uri=f"{scope_target}/decision.md",
                        context_type=ContextType.RESOURCE,
                        score=0.8,
                        abstract="decision note",
                        search_tags=["team=platform"],
                    )
                ]
            )
        return _FakeFindResult(memories=[_memory("viking://user/default/memories/events/plan.md")])

    monkeypatch.setattr(service.search, "find", fake_find)
    response = await client.post(
        "/api/v1/search/search",
        json={
            "query": "decision",
            "mode": "context",
            "peer_scope": "actor",
            "extra_scopes": [{"type": "SHARED_DOCS", "target_uri": scope_target}],
        },
    )

    assert response.status_code == 200, response.text
    result = response.json()["result"]
    scope_calls = [call for call in finds if call["target_uri"] == scope_target]
    assert len(scope_calls) == 1
    assert scope_calls[0]["limit"] == 3
    by_uri = {entry["uri"]: entry for entry in result["entries"]}
    assert by_uri[f"{scope_target}/decision.md"]["tags"] == ["team=platform"]
    assert by_uri[f"{scope_target}/decision.md"]["scope_type"] == "SHARED_DOCS"
    assert by_uri["viking://user/default/memories/events/plan.md"]["tags"] == []
    assert "scope_type" not in by_uri["viking://user/default/memories/events/plan.md"]
    assert "extra_scopes" not in result["stats"]


async def test_context_mode_without_extra_scopes_has_no_scope_stats(
    client: httpx.AsyncClient,
    service,
    monkeypatch,
):
    async def fake_find(**kwargs):
        del kwargs
        return _FakeFindResult()

    monkeypatch.setattr(service.search, "find", fake_find)
    response = await client.post(
        "/api/v1/search/search",
        json={"query": "plain request", "mode": "context", "peer_scope": "actor"},
    )

    assert response.status_code == 200
    assert "extra_scopes" not in response.json()["result"]["stats"]


async def test_list_mode_rejects_extra_scopes(client: httpx.AsyncClient):
    response = await client.post(
        "/api/v1/search/search",
        json={
            "query": "hello",
            "extra_scopes": [{"target_uri": "viking://resources/team-notes", "limit": 5}],
        },
    )

    assert response.status_code == 400
    assert "mode='context'" in response.text


@pytest.mark.parametrize(
    "scopes",
    [
        [{"target_uri": "viking://resources/team-notes", "limit": 0}],
        [{"target_uri": "viking://resources/team-notes", "limit": 11}],
        [{"target_uri": "viking://resources/team-notes", "limit": 5, "source": "ops"}],
        [{"target_uri": "   ", "limit": 5}],
        [{"target_uri": "viking://resources/team-notes", "limit": 5, "min_score": 1.5}],
        [{"target_uri": "viking://resources/team-notes", "limit": 5}] * 6,
    ],
)
async def test_context_mode_rejects_malformed_extra_scopes(
    client: httpx.AsyncClient,
    scopes,
):
    response = await client.post(
        "/api/v1/search/search",
        json={"query": "hello", "mode": "context", "extra_scopes": scopes},
    )

    assert response.status_code == 400
    assert response.json()["error"]["code"] == "INVALID_ARGUMENT"
