# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

"""API contracts for processing, indexing, and retrieval with fixed model responses."""

import base64
import json
import types
from pathlib import Path
from unittest.mock import AsyncMock, Mock

import pytest

from openviking.core.mcp_converter import mcp_to_skill
from openviking.models.rerank import RerankClient
from openviking.server.identity import RequestContext, Role
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config import RerankConfig
from tests.server.test_api_resources import _wait_task_terminal
from tests.server.test_api_skills import _add_skill, _skill_md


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


@pytest.mark.usefixtures("public_resource_dns")
@pytest.mark.parametrize("username", [None, "git-user"])
async def test_skills_api_request_local_git_auth(
    client, app, temp_dir, monkeypatch, caplog, username
):
    from openviking.parse.accessors.git_accessor import GitAccessor
    from openviking.server.body_dump_middleware import create_dump_http_body_middleware

    token = "synthetic-phase1-$;`token`"
    auth = {"token": token, **({"username": username} if username else {})}
    encoded = base64.b64encode(f"{username or 'oauth2'}:{token}".encode()).decode()
    header = f"Authorization: Basic {encoded}"
    repo = "https://github.com/acme/skills"
    calls, dumps = [], []
    monkeypatch.setattr(
        "openviking.parse.accessors.git_accessor.get_parser_download_temp_dir",
        lambda: str(temp_dir),
    )
    failure = b""
    monkeypatch.setenv("GITHUB_TOKEN", "synthetic-ambient-must-not-be-used")
    monkeypatch.setattr(
        "openviking.server.body_dump_middleware._set_span_attr",
        lambda key, value: dumps.append((key, value)),
    )
    app.middleware("http")(create_dump_http_body_middleware())
    archive = AsyncMock(side_effect=AssertionError("Explicit auth must use Git transport"))
    monkeypatch.setattr(GitAccessor, "_github_zip_download", archive)

    async def git_process(*args, **kwargs):
        assert args[0] == "git"
        assert token not in repr(args) and encoded not in repr(args)
        env = kwargs["env"]
        config = {
            env[f"GIT_CONFIG_KEY_{i}"]: env[f"GIT_CONFIG_VALUE_{i}"]
            for i in range(int(env["GIT_CONFIG_COUNT"]))
        }
        assert config[f"http.{repo}.extraHeader"] == header
        assert config["credential.helper"] == config[f"credential.{repo}.helper"] == ""
        assert config[f"http.{repo}.followRedirects"] == "false"
        calls.append(args)
        if "clone" in args and not failure:
            path = Path(args[-1]) / "skills" / "private-skill"
            path.mkdir(parents=True)
            (path / "SKILL.md").write_text(_skill_md("private-skill", f"Revision {len(calls)}"))
            (path / "asset.bin").write_bytes(b"\x00\xff")
        return types.SimpleNamespace(
            returncode=1 if failure else 0,
            communicate=AsyncMock(return_value=(b"a" * 40, failure)),
        )

    monkeypatch.setattr("asyncio.create_subprocess_exec", git_process)
    url = "https://github.com/acme/skills/tree/feature/foo/skills"
    listed = await client.post(
        "/api/v1/skills", json={"data": url, "list_only": True, "auth_config": auth}
    )
    assert listed.status_code == 200, listed.text
    assert listed.json()["result"]["skills"][0]["name"] == "private-skill"
    assert (await client.get("/api/v1/skills/private-skill")).status_code == 404
    added = await client.post(
        "/api/v1/skills", json={"data": url, "wait": True, "auth_config": auth}
    )
    assert added.status_code == 200, added.text
    params = {"include_source": True, "include_integrity": True}
    before = (await client.get("/api/v1/skills/private-skill", params=params)).json()["result"]
    refreshed = await client.put(
        "/api/v1/skills/private-skill",
        json={"from_source": True, "wait": True, "auth_config": auth},
    )
    assert refreshed.status_code == 200, refreshed.text
    current = (await client.get("/api/v1/skills/private-skill", params=params)).json()["result"]
    assert current["content"] != before["content"]
    assert current["source"]["clone_url"] == repo
    assert current["source"]["ref_name"] == "feature/foo"
    assert current["source"]["subdir"] == "skills/private-skill"
    for invalid in [None, {}, {"token": " "}, {"token": token, "username": ""}]:
        count = len(calls)
        invalid_response = await client.put(
            "/api/v1/skills/private-skill",
            json={"from_source": True, "auth_config": invalid},
        )
        assert invalid_response.status_code == 400, invalid_response.text
        assert len(calls) == count
        assert token not in invalid_response.text
    for stderr, code in [
        (b"fatal: Authentication failed", "GIT_AUTH_FAILED"),
        (b"fatal: download failed", "INTERNAL"),
    ]:
        failure = stderr + b" " + token.encode() + b" " + header.encode()
        failed = await client.put(
            "/api/v1/skills/private-skill",
            json={"from_source": True, "auth_config": auth},
        )
        assert failed.status_code >= 400, failed.text
        assert failed.json()["error"]["code"] == code
        assert token not in failed.text and encoded not in failed.text
        unchanged = await client.get("/api/v1/skills/private-skill", params=params)
        assert unchanged.json()["result"] == current
    archive.assert_not_called()

    # An omitted auth object keeps the existing public-source path, without
    # reusing the previous request's token. A private source then rejects it.
    from openviking_cli.exceptions import PermissionDeniedError

    monkeypatch.delenv("GITHUB_TOKEN")
    archive.side_effect = PermissionDeniedError("Private repository requires credentials")
    count = len(calls)
    for method, endpoint, payload in [
        (client.post, "/api/v1/skills", {"data": url}),
        (client.put, "/api/v1/skills/private-skill", {"from_source": True}),
    ]:
        missing = await method(endpoint, json=payload)
        assert missing.status_code == 403, missing.text
        assert token not in missing.text and encoded not in missing.text
    assert len(calls) == count
    assert archive.await_count == 2
    assert all(call.kwargs["github_token"] is None for call in archive.await_args_list)
    unchanged = await client.get("/api/v1/skills/private-skill", params=params)
    assert unchanged.json()["result"] == current

    tasks = await client.get("/api/v1/tasks")
    assert tasks.status_code == 200, tasks.text
    diagnostics = repr(dumps) + caplog.text + tasks.text + json.dumps(current)
    assert token not in diagnostics and encoded not in diagnostics
    for path in temp_dir.rglob("*"):
        if path.is_file():
            contents = path.read_bytes()
            assert token.encode() not in contents and encoded.encode() not in contents


@pytest.mark.parametrize(
    "payload",
    [
        {"data": "https://github.com/acme/skills", "auth_config": value}
        for value in [
            None,
            {},
            "synthetic-token",
            {"token": " "},
            {"token": 1},
            {"token": "synthetic-token", "username": " "},
            {"token": "synthetic-token", "unsupported": "synthetic-token"},
        ]
    ]
    + [
        {"data": source, "auth_config": {"token": "synthetic-token"}}
        for source in [
            "http://github.com/acme/skills",
            "git@github.com:acme/skills.git",
            "ssh://git@github.com/acme/skills.git",
            "git://github.com/acme/skills.git",
            "https://unconfigured.invalid/acme/skills.git",
            "file:///synthetic/SKILL.md",
            _skill_md("inline", "Inline"),
            {"name": "inline", "description": "Inline"},
            "https://user:synthetic-token@github.com/acme/skills",
            "https://github.com/acme/skills/tree/main/skills?token=synthetic-token",
            "https://github.com/acme/skills/tree/main/skills#synthetic-token",
        ]
    ]
    + [{"temp_file_id": "unconsumed", "auth_config": {"token": "synthetic-token"}}],
)
async def test_skills_api_rejects_invalid_git_auth_before_network(client, monkeypatch, payload):
    network = AsyncMock(side_effect=AssertionError("Invalid auth must not fetch"))
    monkeypatch.setattr("openviking.parse.accessors.git_accessor.GitAccessor.access", network)
    guard = Mock(side_effect=AssertionError("Invalid auth must fail before DNS"))
    monkeypatch.setattr("openviking.service.skill.sources.ensure_public_remote_target", guard)
    monkeypatch.setenv("GITHUB_TOKEN", "synthetic-ambient-must-not-be-used")
    response = await client.post("/api/v1/skills", json=payload)
    assert response.status_code == 400, response.text
    assert "synthetic-token" not in response.text
    network.assert_not_called()
    guard.assert_not_called()


async def test_skills_api_auth_requires_recorded_git_refresh(client, monkeypatch):
    await _add_skill(client, "inline", "Original inline skill")
    network = AsyncMock(side_effect=AssertionError("Inline refresh must not fetch"))
    monkeypatch.setattr("openviking.parse.accessors.git_accessor.GitAccessor.access", network)
    for payload in [
        {"data": _skill_md("inline", "Replacement")},
        {"data": "https://github.com/acme/skills"},
        {"temp_file_id": "unconsumed"},
        {"from_source": True},
    ]:
        response = await client.put(
            "/api/v1/skills/inline", json={**payload, "auth_config": {"token": "synthetic-token"}}
        )
        assert response.status_code == 400, response.text
        assert "synthetic-token" not in response.text
    network.assert_not_called()
    detail = (await client.get("/api/v1/skills/inline")).json()["result"]
    assert detail["description"] == "Original inline skill"
