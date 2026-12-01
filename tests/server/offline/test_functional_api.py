# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

"""API contracts for processing, indexing, and retrieval with fixed model responses."""

import pytest

from openviking.core.mcp_converter import mcp_to_skill
from openviking.models.rerank import RerankClient
from openviking.server.identity import RequestContext, Role
from openviking.storage.vector_ids import vector_record_id
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config import RerankConfig
from tests.server.test_api_resources import _wait_task_terminal


@pytest.mark.parametrize(
    "auth_mode, enable_default_resources",
    [("api_key", True), ("api_key", False), ("dev", False), ("trusted", False)],
)
async def test_default_resource_policy_validates_creation_before_identity_write(
    temp_dir, monkeypatch, auth_mode, enable_default_resources
):
    import httpx

    from openviking.server.app import create_app
    from openviking.server.config import ServerConfig
    from openviking.server.dependencies import set_service
    from openviking.server.runtime import initialize_auth_plugin
    from openviking.service.core import OpenVikingService
    from openviking_cli.utils.config.open_viking_config import OpenVikingConfigSingleton
    from tests.server.conftest import _install_fake_embedder

    _install_fake_embedder(monkeypatch)
    OpenVikingConfigSingleton.reset_instance()
    OpenVikingConfigSingleton.initialize(
        config_dict={
            "enable_default_resources": enable_default_resources,
            "enable_watch_scheduler": False,
            "storage": {"workspace": str(temp_dir / "empty"), "agfs": {"backend": "local"}},
        }
    )
    service = OpenVikingService(path=str(temp_dir / "empty"))
    config = ServerConfig(
        auth_mode=auth_mode,
        root_api_key="root" if auth_mode != "dev" else None,
        trusted_identity_flush_interval_seconds=0,
    )
    app = create_app(config=config, service=service)
    try:
        await service.initialize()
        set_service(service)
        default_workspace_exists = await service.viking_fs.exists(
            "viking://resources/.abstract.md",
            ctx=RequestContext(user=UserIdentifier.the_default_user(), role=Role.ROOT),
        )
        assert default_workspace_exists == enable_default_resources
        if auth_mode in {"dev", "trusted"}:
            with pytest.raises(ValueError, match=f"auth_mode='{auth_mode}'.*Cluster.*VLM"):
                await initialize_auth_plugin(app, service, config)
            assert not (temp_dir / "empty" / "viking" / "_system" / "accounts.json").exists()
            return
        await initialize_auth_plugin(app, service, config)
        if not enable_default_resources:
            assert not (temp_dir / "empty" / "vectordb").exists()
        manager = app.state.api_key_manager
        assert await manager.get_account("default") is None
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app), base_url="http://test"
        ) as client:
            response = await client.post(
                "/api/v1/admin/accounts",
                headers={"X-API-Key": "root"},
                json={"account_id": "new", "admin_user_id": "admin"},
            )
            assert response.status_code == 400, response.text
            assert "VLM" in response.text
            assert await manager.get_account("new") is None
    finally:
        plugin = getattr(app.state, "auth_plugin", None)
        if plugin is not None:
            await plugin.shutdown()
        await service.close()
        set_service(None)


@pytest.mark.parametrize("auth_mode", ["api_key", "trusted"])
async def test_valid_cluster_creates_default_record_without_workspace(
    temp_dir, monkeypatch, auth_mode
):
    from openviking.server.app import create_app
    from openviking.server.config import ServerConfig
    from openviking.server.runtime import initialize_auth_plugin
    from openviking.service.core import OpenVikingService
    from openviking_cli.utils.config import get_openviking_config, set_openviking_config
    from tests.server.conftest import _install_fake_embedder, _install_fake_vlm

    _install_fake_embedder(monkeypatch)
    _install_fake_vlm(monkeypatch)
    set_openviking_config(
        get_openviking_config().model_copy(update={"enable_default_resources": False})
    )
    service = OpenVikingService(path=str(temp_dir / "data"))
    config = ServerConfig(
        auth_mode=auth_mode, root_api_key="root", trusted_identity_flush_interval_seconds=0
    )
    app = create_app(config=config, service=service)
    try:
        await service.initialize()
        await initialize_auth_plugin(app, service, config)
        manager = app.state.api_key_manager
        assert await manager.get_account("default") is not None
        assert not await service.viking_fs.exists(
            "viking://resources/.abstract.md",
            ctx=RequestContext(user=UserIdentifier.the_default_user(), role=Role.ROOT),
        )
    finally:
        plugin = getattr(app.state, "auth_plugin", None)
        if plugin is not None:
            await plugin.shutdown()
        await service.close()


def result(response):
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["status"] == "ok", body
    assert not body.get("error"), body
    return body["result"]


async def write(client, uri, content):
    written = result(
        await client.post(
            "/api/v1/content/write",
            json={"uri": uri, "content": content, "mode": "create", "wait": True},
        )
    )
    assert written["vector_status"] == "complete", written
    assert written["semantic_status"] != "failed", written
    for queue in (written.get("queue_status") or {}).values():
        assert not queue.get("error_count", 0), queue
        assert not queue.get("errors"), queue
    return written


async def read(client, uri):
    return result(await client.get("/api/v1/content/read", params={"uri": uri}))


async def assert_indexed(client, uri, context_type="resources"):
    found = result(
        await client.post(
            "/api/v1/search/find",
            json={
                "query": "",
                "target_uri": uri,
                "filter": {"op": "must", "field": "uri", "conds": [uri]},
                "level": [2],
                "limit": 5,
            },
        )
    )
    assert any(hit["uri"] == uri for hit in found[context_type]), found


async def _seed_memories(service, user, directory, names, *, exact_match=True):
    ctx = RequestContext(user=user, role=Role.ROOT)
    fs = service.viking_fs
    await fs.mkdir(directory, exist_ok=True, ctx=ctx)
    dimension = fs.query_embedder.get_dimension()
    # The offline query embedder returns 0.1 in every dimension.
    vector = [0.1] * dimension if exact_match else [0.1, 0.0] * (dimension // 2)
    records = []
    for name in names:
        uri = f"{directory}/{name}.md"
        await fs.write_file(uri, f"Release notes for {name}.", ctx=ctx)
        records.append(
            {
                "id": vector_record_id(user.account_id, uri),
                "account_id": user.account_id,
                "uri": uri,
                "context_type": "memory",
                "level": 2,
                "abstract": f"Release notes for {name}.",
                "vector": vector,
            }
        )
    assert len(await fs.vector_store.upsert_many(records, ctx=ctx)) == len(records)


async def _search_context(client, **options):
    return result(
        await client.post(
            "/api/v1/search/search",
            headers={"X-OpenViking-Actor-Peer": "current"},
            json={"query": "release", "mode": "context", **options},
        )
    )


@pytest.mark.parametrize(
    "options", [{"quotas": {"events": 1}}, {"purpose": "coding"}], ids=["events", "coding"]
)
@pytest.mark.parametrize("peer_id", ["other", "p" * 256], ids=["short-peer", "long-peer"])
async def test_cross_peer_context_recalls_events_amid_higher_scoring_entities(
    client, service, options, peer_id
):
    user = UserIdentifier.the_default_user()
    memories = f"viking://user/default/peers/{peer_id}/memories"
    await _seed_memories(service, user, f"{memories}/events", ["release"], exact_match=False)
    found = await _search_context(client, **options)
    assert [entry["uri"] for entry in found["entries"]] == [f"{memories}/events/release.md"], found

    await _seed_memories(service, user, f"{memories}/entities", [f"entity-{i}" for i in range(100)])

    found = await _search_context(client, **options)
    events = [
        (entry["uri"], entry["origin"])
        for entry in found["entries"]
        if entry["category"] == "events"
    ]
    assert events == [(f"{memories}/events/release.md", "other_peer")], found


@pytest.mark.parametrize("actor_hits", [3, 4])
@pytest.mark.parametrize("peer_id", ["other", "p" * 256], ids=["short-peer", "long-peer"])
async def test_cross_peer_context_keeps_other_peer_candidates_amid_actor_hits(
    client, service, actor_hits, peer_id
):
    user = UserIdentifier.the_default_user()
    peers = "viking://user/default/peers"
    await _seed_memories(
        service, user, f"{peers}/{peer_id}/memories/events", ["release"], exact_match=False
    )
    await _seed_memories(
        service, user, f"{peers}/current/memories/events", [f"actor-{i}" for i in range(actor_hits)]
    )

    found = await _search_context(client, quotas={"events": 1})
    assert found["stats"]["searched"]["events"] == 2, found
    assert [entry["origin"] for entry in found["entries"]] == ["actor_peer"], found


async def test_cross_peer_context_finds_stable_peer_after_unrelated_delete(
    client, service, monkeypatch
):
    user = UserIdentifier.the_default_user()
    ctx = RequestContext(user=user, role=Role.ROOT)
    peers = "viking://user/default/peers"
    noise = f"{peers}/noise/memories/entities"
    events = f"{peers}/{'p' * 256}/memories/events"
    await _seed_memories(service, user, events, ["release"])
    dimension = service.viking_fs.query_embedder.get_dimension()
    records = []
    for i in range(100):
        uri = f"{noise}/entity-{i}"
        records.append(
            {
                "id": vector_record_id(user.account_id, uri, level=0),
                "account_id": user.account_id,
                "uri": uri,
                "context_type": "memory",
                "level": 0,
                "vector": [0.1] * dimension,
            }
        )
    store = service.vikingdb_manager
    assert len(await store.upsert_many(records, ctx=ctx)) == len(records)
    lookup = store.filter_in_tenant
    batch_sizes = []

    async def delete_after_first_lookup(**kwargs):
        rows = await lookup(**kwargs)
        if not batch_sizes:
            assert rows and all(row["uri"].startswith(f"{noise}/") for row in rows)
            assert await store.delete([rows[0]["id"]], ctx=ctx) == 1
        batch_sizes.append(len(rows))
        return rows

    monkeypatch.setattr(store, "filter_in_tenant", delete_after_first_lookup)
    found = await _search_context(client, quotas={"events": 1})
    assert [entry["uri"] for entry in found["entries"]] == [f"{events}/release.md"], found
    assert 0 < batch_sizes[0] < len(records)
    assert batch_sizes[1:] == [1, 0]


async def test_cross_peer_context_respects_filters_threshold_and_scope(client, service):
    # Share a prefix with the actor while still being a different peer.
    peer_id = "current-" + "p" * 248
    directory = f"viking://user/default/peers/{peer_id}/memories/events"
    target = f"{directory}/release.md"
    await _seed_memories(
        service, UserIdentifier.the_default_user(), directory, ["release"], exact_match=False
    )
    await _seed_memories(
        service, UserIdentifier("another-account", "default"), directory, ["foreign"]
    )
    await _seed_memories(
        service,
        UserIdentifier.the_default_user("another-user"),
        "viking://user/another-user/peers/other/memories/events",
        ["foreign"],
    )

    # Leave room for any out-of-scope records to appear in both stats and entries.
    options = {"quotas": {"events": 3}}
    found = await _search_context(client, **options)
    assert found["stats"]["searched"]["events"] == 1, found
    assert [entry["uri"] for entry in found["entries"]] == [target], found
    flat = await _search_context(client)
    assert flat["stats"]["quotas"] is None, flat
    assert [entry["uri"] for entry in flat["entries"] if entry["origin"] == "other_peer"] == [
        target
    ], flat

    matching_filter = {"op": "must", "field": "uri", "conds": [target]}
    matched = await _search_context(client, **options, filter=matching_filter, score_threshold=0.5)
    assert [entry["uri"] for entry in matched["entries"]] == [target], matched

    excluding_filter = {"op": "must_not", "field": "uri", "conds": [target]}
    for restriction in (
        {"filter": excluding_filter},
        {"score_threshold": 0.99},
        {"peer_scope": "actor"},
    ):
        excluded = await _search_context(client, **options, **restriction)
        assert excluded["entries"] == [], excluded


@pytest.mark.parametrize("mcp_format", [False, True], ids=["dict", "mcp"])
async def test_add_skill_stores_content_and_indexes_all_levels(client, mcp_format):
    name = "offline_calculator"
    description = "Perform mathematical calculations"
    skill = {
        "name": name,
        "description": description,
        "content": "# Calculator\n\nEvaluate the supplied expression.",
    }
    if mcp_format:
        skill = {
            "name": name,
            "description": description,
            "inputSchema": {
                "type": "object",
                "properties": {"expression": {"type": "string"}},
                "required": ["expression"],
            },
        }
    # The regular dict takes the default async route. MCP uses the blocking route
    # so its assertions also verify that wait=True returns the queue results.
    request = {"data": skill, "wait": True} if mcp_format else {"data": skill}
    added = result(await client.post("/api/v1/skills", json=request))
    assert added["status"] == "success", added
    expected_name = name.replace("_", "-") if mcp_format else name
    assert added["name"] == expected_name
    root = added["root_uri"]
    assert root.endswith(f"/skills/{expected_name}")
    if mcp_format:
        assert added["queue_status"]["Embedding"]["error_count"] == 0
    else:
        task_id = added["task_id"]
        task = await _wait_task_terminal(client, task_id)
        assert task["status"] == "completed", task
        assert task["task_type"] == "add_skill"
        assert task["result"]["root_uri"] == root
    shown = result(await client.get(f"/api/v1/skills/{expected_name}"))
    assert shown["name"] == expected_name
    assert shown["description"] == description
    expected = mcp_to_skill(skill)["content"] if mcp_format else skill["content"]
    assert expected.strip() in shown["content"]
    assert any(file["name"] == "SKILL.md" for file in shown["files"])
    await assert_indexed(client, f"{root}/SKILL.md", "skills")
    for level in (0, 1):
        found = result(
            await client.post(
                "/api/v1/search/find",
                json={
                    "query": "",
                    "target_uri": root,
                    "filter": {"op": "must", "field": "uri", "conds": [root]},
                    "level": [level],
                    "limit": 5,
                },
            )
        )
        assert any(hit["uri"] == root and hit["level"] == level for hit in found["skills"]), found


async def test_resource_import_persists_content_and_index(offline_resource_api):
    client, root = offline_resource_api
    entries = result(
        await client.get("/api/v1/fs/ls", params={"uri": root, "simple": True, "recursive": True})
    )
    assert entries, entries
    uri = next(uri for uri in entries if uri.endswith("oauth.md"))
    assert "Use OAuth authorization codes" in await read(client, uri)
    await assert_indexed(client, uri)


async def test_resource_delete_removes_files_and_index(offline_resource_api):
    client, root = offline_resource_api
    found = result(
        await client.post(
            "/api/v1/search/find",
            json={"query": "OAuth", "target_uri": root, "level": [2], "limit": 5},
        )
    )
    assert found["resources"], found
    result(await client.request("DELETE", "/api/v1/fs", params={"uri": root, "recursive": True}))
    missing = await client.get("/api/v1/fs/stat", params={"uri": root})
    assert missing.status_code == 404, missing.text
    # Search the parent, so absence is established by index filtering rather
    # than just the deleted target's filesystem existence check.
    after = result(
        await client.post(
            "/api/v1/search/find",
            json={"query": "OAuth", "target_uri": "viking://resources", "level": [2], "limit": 5},
        )
    )
    assert not any(
        hit["uri"] == root or hit["uri"].startswith(root + "/") for hit in after["resources"]
    ), after


async def test_basic_retrieval_contract(offline_resource_api, service, monkeypatch):
    client, root = offline_resource_api
    payload = {"query": "how to authenticate", "target_uri": root, "level": [2], "limit": 1}
    baseline = result(await client.post("/api/v1/search/find", json=payload))
    [hit] = baseline["resources"]
    assert hit["uri"] == f"{root}/oauth.md"
    assert hit["level"] == 2
    assert hit["score"] > 0
    assert baseline["total"] == 1
    assert baseline["memories"] == baseline["skills"] == []

    class Model:
        def rerank_batch(self, query, documents):
            assert query == payload["query"]
            assert len(documents) == 1
            return [0.6]

    monkeypatch.setattr(service.viking_fs, "rerank_config", RerankConfig(ak="ak", sk="sk"))
    monkeypatch.setattr(RerankClient, "from_config", lambda config: Model())

    found = result(await client.post("/api/v1/search/find", json=payload))
    assert found == baseline

    searched = result(await client.post("/api/v1/search/search", json=payload))
    assert searched["total"] == 1
    assert searched["memories"] == searched["skills"] == []
    assert searched["resources"] == [{**hit, "score": 0.6}]


async def test_copy_file_preserves_source_content_and_index(client):
    source, target = "viking://resources/source.md", "viking://resources/target.md"
    content = "# Copy payload\n\nSource must remain after copying."
    await write(client, source, content)
    await assert_indexed(client, source)
    copied = result(await client.post("/api/v1/fs/cp", json={"from_uri": source, "to_uri": target}))
    assert copied["from"] == source
    assert copied["to"] == target
    assert copied["recursive"] is False
    assert copied["vectors"]["scanned"] > 0, copied
    assert copied["vectors"]["written"] == copied["vectors"]["scanned"], copied
    for uri in (source, target):
        assert await read(client, uri) == content
        await assert_indexed(client, uri)
    result(await client.request("DELETE", "/api/v1/fs", params={"uri": source}))
    assert await read(client, target) == content
    await assert_indexed(client, target)


async def test_copy_overwrites_target_content_and_index(client, service):
    source, target = "viking://resources/source.md", "viking://resources/target.md"
    await write(client, source, "New source content.")
    old_content = "Old target content must be replaced.\n" * 200
    await write(client, target, old_content)
    ctx = RequestContext(user=UserIdentifier.the_default_user(), role=Role.ROOT)
    index = service.viking_fs.vector_store
    before = await index.get_l2_diff_records_by_uris([source, target], ctx=ctx)
    assert set(before) == {source, target}
    assert before[source]["md5"] and before[target]["md5"]
    assert before[source]["md5"] != before[target]["md5"]
    copied = result(await client.post("/api/v1/fs/cp", json={"from_uri": source, "to_uri": target}))
    assert copied["phase"] == "completed"
    for uri in (source, target):
        assert await read(client, uri) == "New source content."
        await assert_indexed(client, uri)
    after = await index.get_l2_diff_records_by_uris([source, target], ctx=ctx)
    assert after[source] == before[source]
    assert after[target] == before[source]
    assert after[target]["md5"] != before[target]["md5"]


async def test_copy_directory_requires_recursive_and_copies_tree(client):
    source, target = "viking://resources/source", "viking://resources/target"
    for uri in (source, source + "/nested", source + "/empty"):
        result(await client.post("/api/v1/fs/mkdir", json={"uri": uri}))
    await write(client, source + "/nested/child.md", "Recursive copy child.")
    refused = await client.post("/api/v1/fs/cp", json={"from_uri": source, "to_uri": target})
    assert refused.status_code == 400, refused.text
    error = refused.json()["error"]
    assert error["code"] == "INVALID_ARGUMENT"
    assert error["message"] == f"Cannot copy directory without --recursive: {source}"
    missing = await client.get("/api/v1/fs/stat", params={"uri": target})
    assert missing.status_code == 404, missing.text
    result(await client.post("/api/v1/system/wait", json={}))
    copied = result(
        await client.post(
            "/api/v1/fs/cp",
            json={"from_uri": source, "to_uri": target, "recursive": True},
        )
    )
    assert copied["recursive"] is True
    for root in (source, target):
        assert await read(client, root + "/nested/child.md") == "Recursive copy child."
        result(await client.get("/api/v1/fs/stat", params={"uri": root + "/empty"}))
        await assert_indexed(client, root + "/nested/child.md")


@pytest.mark.parametrize("source_is_dir", [False, True], ids=["file-to-dir", "dir-to-file"])
async def test_copy_rejects_file_directory_conflicts(client, source_is_dir):
    file_uri, directory = "viking://resources/file.md", "viking://resources/directory"
    result(await client.post("/api/v1/fs/mkdir", json={"uri": directory}))
    await write(client, file_uri, "File remains.")
    await write(client, directory + "/child.md", "Directory child remains.")
    source, target = (directory, file_uri) if source_is_dir else (file_uri, directory)
    refused = await client.post(
        "/api/v1/fs/cp",
        json={"from_uri": source, "to_uri": target, "recursive": source_is_dir},
    )
    assert refused.status_code == 400, refused.text
    assert refused.json()["error"]["code"] == "INVALID_ARGUMENT"
    assert await read(client, file_uri) == "File remains."
    assert await read(client, directory + "/child.md") == "Directory child remains."
