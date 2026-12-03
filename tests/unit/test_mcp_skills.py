# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Skills extension contracts through /mcp, with the disk-backed test filesystem."""

import base64
import hashlib
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import FastAPI
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client
from starlette.routing import Route

import openviking.server.mcp_endpoint as mcp_endpoint
from openviking.server.auth.plugins import DevAuthPlugin
from openviking.server.config import ServerConfig
from openviking.server.dependencies import get_service_or_none, set_service
from openviking.server.identity import RequestContext, Role
from openviking.server.mcp_endpoint import create_mcp_app
from openviking.service.fs_service import FSService
from openviking.storage.viking_fs import VikingFS
from openviking_cli.exceptions import PermissionDeniedError, UnauthenticatedError
from openviking_cli.session.user_id import UserIdentifier
from tests.utils.mock_agfs import MockLocalAGFS

DEFAULT_CTX = RequestContext(UserIdentifier.the_default_user("test_user"), Role.ROOT)
SKILL_ROOT = "viking://user/test_user/skills/published-skill"


@pytest.fixture
def service(tmp_path):
    # Exercise real URI resolution, ACL-capable FS operations and publication,
    # without starting unrelated model, indexing or native privacy services.
    viking_fs = VikingFS(agfs=MockLocalAGFS(root_path=tmp_path / "storage"))
    return SimpleNamespace(
        fs=FSService(viking_fs=viking_fs),
        viking_fs=viking_fs,
        mcps=SimpleNamespace(read_live_context=AsyncMock(return_value=None)),
    )


@pytest.fixture
async def client(service):
    previous = get_service_or_none()
    set_service(service)
    app = FastAPI()
    app.state.config = ServerConfig()
    app.state.auth_plugin = DevAuthPlugin()
    app.state.api_key_manager = SimpleNamespace(get_groups=AsyncMock(return_value=[]))
    app.routes.append(Route("/mcp", endpoint=create_mcp_app(), methods=["GET", "POST", "DELETE"]))
    transport = httpx.ASGITransport(app=app)
    try:
        async with httpx.AsyncClient(transport=transport, base_url="http://ov.test") as client:
            yield client
    finally:
        set_service(previous)


async def _skills_rpc(client, method, params=None, *, user="test_user", account=None, headers=None):
    arguments = {
        **(params or {}),
        "_meta": {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {
                "extensions": {"io.modelcontextprotocol/skills": {}}
            },
        },
    }
    request_headers = {
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": method,
        "X-OpenViking-User": user,
    }
    if account is not None:
        request_headers["X-OpenViking-Account"] = account
    if method in {"resources/read", "tools/call"}:
        request_headers["Mcp-Name"] = arguments.get("uri", arguments.get("name", ""))
    request_headers.update(headers or {})
    return await client.post(
        "/mcp",
        headers=request_headers,
        json={"jsonrpc": "2.0", "id": 1, "method": method, "params": arguments},
    )


async def _seed_published_skill(service, root="viking://user/test_user/skills/published-skill"):
    files = {
        "SKILL.md": (
            "---\nname: published-skill\ndescription: A remote workflow\nlicense: MIT\n"
            "metadata:\n  version: '1.0'\nx-custom:\n  enabled: true\n---\n"
            "Read references/guide.md and leave {{ov_privacy:placeholder}} unchanged.\r\n"
        ).encode(),
        "references/guide.md": "# Reference\n中文参考\n".encode(),
        "assets/example.bin": b"\x00\xff\xfe\x80",
        ".abstract.md": b"generated summary",
        "references/.overview.md": b"generated nested overview",
        ".source.json": b'{"source": "internal"}',
    }
    for path, data in files.items():
        await service.viking_fs.write_file(f"{root}/{path}", data, ctx=DEFAULT_CTX)
    return root, files


async def test_stateless_skills_discovery_and_tools_share_real_endpoint(client):
    discovered = await _skills_rpc(client, "server/discover")
    assert discovered.status_code == 200, discovered.text
    capabilities = discovered.json()["result"]["capabilities"]
    assert capabilities["extensions"]["io.modelcontextprotocol/skills"] == {"directoryRead": True}
    assert "resources" in capabilities and "tools" in capabilities
    assert discovered.json()["result"]["instructions"] == mcp_endpoint.mcp.instructions
    assert all(
        word in discovered.json()["result"]["instructions"] for word in ("find", "list", "read")
    )
    listed = await _skills_rpc(client, "skills/list")
    result = listed.json()["result"]
    assert result["resultType"] == "complete"
    assert result["cacheScope"] == "private" and result["ttlMs"] == 0
    assert result["skills"] == []
    remainder = await _skills_rpc(client, "skills/list", {"cursor": result["nextCursor"]})
    assert remainder.json()["result"]["skills"] == []
    assert "nextCursor" not in remainder.json()["result"]
    tools = await _skills_rpc(client, "tools/list")
    names = {tool["name"] for tool in tools.json()["result"]["tools"]}
    assert {"read", "find", "list", "health"} <= names
    called = await _skills_rpc(client, "tools/call", {"name": "health", "arguments": {}})
    assert called.status_code == 200, called.text
    assert called.json()["result"]["isError"] is False
    # This registered tool needs the SDK's HTTP request context as well as OV identity.
    groups = await _skills_rpc(client, "tools/call", {"name": "list_groups", "arguments": {}})
    assert groups.status_code == 200, groups.text
    assert groups.json()["result"]["isError"] is False
    templates = await _skills_rpc(client, "resources/templates/list")
    assert templates.json()["result"]["resourceTemplates"] == []


async def test_stateless_skills_manifest_raw_bytes_and_update(client, service):
    root, files = await _seed_published_skill(service)
    response = await _skills_rpc(client, "skills/get", {"uri": root + "/SKILL.md"})
    assert response.status_code == 200, response.text
    entry = response.json()["result"]["skill"]
    assert entry["frontmatter"]["x-custom"] == {"enabled": True}
    assert entry["frontmatter"]["metadata"] == {"version": "1.0"}
    assert entry["frontmatter"]["license"] == "MIT"
    assert {item["uri"][len(root) + 1 :] for item in entry["resources"]} == {
        "SKILL.md",
        "references/guide.md",
        "assets/example.bin",
    }
    for item in entry["resources"]:
        result = await _skills_rpc(client, "resources/read", {"uri": item["uri"]})
        assert result.status_code == 200, result.text
        [content] = result.json()["result"]["contents"]
        data = content["text"].encode() if "text" in content else base64.b64decode(content["blob"])
        assert data == files[item["uri"][len(root) + 1 :]]
        assert len(data) == item["size"]
        assert "sha256:" + hashlib.sha256(data).hexdigest() == item["digest"]
    await service.viking_fs.write_file(root + "/references/guide.md", b"updated", ctx=DEFAULT_CTX)
    refreshed = await _skills_rpc(client, "skills/get", {"uri": root + "/SKILL.md"})
    assert entry["resources"] != refreshed.json()["result"]["skill"]["resources"]
    ordinary = await _skills_rpc(
        client,
        "tools/call",
        {
            "name": "read",
            "arguments": {
                "uri": root + "/references/guide.md",
            },
        },
    )
    assert ordinary.status_code == 200
    assert ordinary.json()["result"]["content"][0]["text"] == "updated"


async def test_stateless_skills_paging_directories_and_identity(client, service):
    root, _ = await _seed_published_skill(service)
    shared, _ = await _seed_published_skill(service, "viking://agent/skills/published-skill")
    cursor, uris = None, []
    while True:
        response = await _skills_rpc(client, "skills/list", {"cursor": cursor} if cursor else {})
        assert response.status_code == 200, response.text
        result = response.json()["result"]
        uris.extend(entry["uri"] for entry in result["skills"])
        cursor = result.get("nextCursor")
        if cursor is None:
            break
        foreign = await _skills_rpc(client, "skills/list", {"cursor": cursor}, user="another-user")
        assert foreign.status_code == 400
    assert root + "/SKILL.md" in uris and shared + "/SKILL.md" in uris
    assert len(uris) == len(set(uris)) == 2
    children = await _skills_rpc(client, "resources/directory/read", {"uri": root})
    assert children.status_code == 200, children.text
    assert {r["name"] for r in children.json()["result"]["resources"]} == {
        "published-skill",
        "references",
        "assets",
    }
    for params in ({"uri": root}, {"uri": root + "/SKILL.md"}):
        denied = await _skills_rpc(client, "skills/get", params, user="another-user")
        assert denied.status_code in {400, 403}
    other_account = await _skills_rpc(
        client, "skills/get", {"uri": shared + "/SKILL.md"}, account="other-account"
    )
    assert other_account.status_code in {400, 403}


@pytest.mark.parametrize(
    "suffix",
    [
        "/.abstract.md",
        "/.source.json",
        "/references/.overview.md",
        "/../SKILL.md",
        "/%2e%2e/SKILL.md",
        "/%252e%252e/SKILL.md",
        "/references%2fguide.md",
        "/SKILL.md?x=1",
    ],
)
async def test_stateless_skills_reject_unpublished_paths(client, suffix):
    response = await _skills_rpc(client, "resources/read", {"uri": SKILL_ROOT + suffix})
    assert response.status_code == 400, response.text
    assert response.json()["error"]["code"] == -32602


async def test_stateless_skills_validate_wire_and_keep_tool_errors(client):
    mismatch = await _skills_rpc(client, "skills/list", headers={"Mcp-Method": "tools/call"})
    assert mismatch.status_code == 400 and mismatch.json()["error"]["code"] == -32020
    unknown = await _skills_rpc(client, "skills/unknown")
    assert unknown.status_code == 404 and unknown.json()["error"]["code"] == -32601
    missing = await _skills_rpc(client, "skills/get", {"uri": SKILL_ROOT + "/missing.md"})
    assert missing.status_code == 400 and missing.json()["error"]["code"] == -32602
    tool_error = await _skills_rpc(client, "tools/call", {"name": "read", "arguments": {}})
    assert tool_error.status_code == 200, tool_error.text
    assert tool_error.json()["result"]["isError"] is True


async def test_stateless_skills_file_and_byte_limits(client, service):
    root, files = await _seed_published_skill(service)
    for i in range(509):
        await service.viking_fs.write_file(f"{root}/references/file-{i}.txt", b"", ctx=DEFAULT_CTX)
    accepted = await _skills_rpc(client, "skills/get", {"uri": root + "/SKILL.md"})
    assert accepted.status_code == 200, accepted.text
    assert len(accepted.json()["result"]["skill"]["resources"]) == 512
    cursor, children = None, set()
    while True:
        directory = await _skills_rpc(
            client,
            "resources/directory/read",
            {
                "uri": root + "/references",
                **({"cursor": cursor} if cursor else {}),
            },
        )
        assert directory.status_code == 200, directory.text
        result = directory.json()["result"]
        children.update(child["name"] for child in result["resources"])
        cursor = result.get("nextCursor")
        if cursor is None:
            break
    assert len(children) == 510 and ".overview.md" not in children
    await service.viking_fs.write_file(root + "/references/overflow.txt", b"", ctx=DEFAULT_CTX)
    rejected = await _skills_rpc(client, "skills/get", {"uri": root + "/SKILL.md"})
    assert rejected.status_code == 400 and "512" in rejected.json()["error"]["message"]

    other = "viking://agent/skills/published-skill"
    await _seed_published_skill(service, other)
    remaining = 16 * 1024 * 1024 - len(files["SKILL.md"]) - len(files["references/guide.md"])
    await service.viking_fs.write_file(
        other + "/assets/example.bin", b"x" * remaining, ctx=DEFAULT_CTX
    )
    accepted = await _skills_rpc(client, "skills/get", {"uri": other + "/SKILL.md"})
    assert accepted.status_code == 200, accepted.text
    assert (
        sum(r["size"] for r in accepted.json()["result"]["skill"]["resources"]) == 16 * 1024 * 1024
    )
    await service.viking_fs.write_file(
        other + "/assets/example.bin", b"x" * (remaining + 1), ctx=DEFAULT_CTX
    )
    rejected = await _skills_rpc(client, "skills/get", {"uri": other + "/SKILL.md"})
    assert rejected.status_code == 400, rejected.text


async def test_stateless_skills_recheck_filesystem_access_after_manifest(
    client, service, monkeypatch
):
    root, _ = await _seed_published_skill(service, "viking://agent/skills/published-skill")
    allowed = True
    original = service.viking_fs._ensure_access

    async def ensure_access(uri, ctx=None, **kwargs):
        await original(uri, ctx, **kwargs)
        if not allowed and uri.startswith(root):
            raise PermissionDeniedError("Access revoked")

    monkeypatch.setattr(service.viking_fs, "_ensure_access", ensure_access)
    manifest = await _skills_rpc(client, "skills/get", {"uri": root + "/SKILL.md"})
    assert manifest.status_code == 200, manifest.text
    allowed = False
    for method, uri in (
        ("skills/get", root + "/SKILL.md"),
        ("resources/read", root + "/references/guide.md"),
        ("resources/directory/read", root),
    ):
        revoked = await _skills_rpc(client, method, {"uri": uri})
        assert revoked.status_code == 403, revoked.text
        assert "中文参考" not in revoked.text


async def test_skills_endpoint_keeps_legacy_handshake_and_tool_workflow(client, service):
    root, _ = await _seed_published_skill(service)
    client.headers["X-OpenViking-User"] = "test_user"
    async with mcp_endpoint.mcp_lifespan():
        async with streamable_http_client("http://ov.test/mcp", http_client=client) as (
            read_stream,
            write_stream,
            _,
        ):
            async with ClientSession(read_stream, write_stream) as session:
                result = await session.initialize()
                assert result.protocolVersion == "2025-11-25"
                assert result.capabilities.tools is not None
                assert result.instructions == mcp_endpoint.mcp.instructions
                # A tools-only host can read workflows without using instructions
                # or exposing the Skills extension's protocol methods to its model.
                tools = await session.list_tools()
                assert {"find", "read", "list"} <= {tool.name for tool in tools.tools}
                definition = await session.call_tool("read", {"uri": root + "/SKILL.md"})
                assert not definition.isError
                assert "Read references/guide.md" in definition.content[0].text
                listing = await session.call_tool("list", {"uri": root + "/references"})
                assert not listing.isError
                assert "guide.md" in listing.content[0].text
                reference = await session.call_tool("read", {"uri": root + "/references/guide.md"})
                assert not reference.isError
                assert reference.content[0].text == "# Reference\n中文参考\n"


async def test_stateless_skills_pages_catalog_and_skips_invalid_definitions(client, service):
    expected = set()
    for i in range(17):
        uri = f"viking://user/test_user/skills/workflow-{i}/SKILL.md"
        await service.viking_fs.write_file(
            uri, f"---\nname: workflow-{i}\ndescription: Workflow\n---\n", ctx=DEFAULT_CTX
        )
        expected.add(uri)
    invalid = "viking://user/test_user/skills/invalid_name/SKILL.md"
    await service.viking_fs.write_file(
        invalid, "---\nname: invalid_name\ndescription: Legacy\n---\n", ctx=DEFAULT_CTX
    )
    cursor, uris, seen = None, [], set()
    while True:
        response = await _skills_rpc(client, "skills/list", {"cursor": cursor} if cursor else {})
        assert response.status_code == 200, response.text
        result = response.json()["result"]
        uris.extend(entry["uri"] for entry in result["skills"])
        cursor = result.get("nextCursor")
        if cursor is None:
            break
        assert cursor not in seen
        seen.add(cursor)
    assert len(uris) == len(set(uris)) == 17 and set(uris) == expected
    rejected = await _skills_rpc(client, "skills/get", {"uri": invalid})
    assert rejected.status_code == 400


async def test_stateless_skills_authentication_precedes_dispatch(client, monkeypatch):
    monkeypatch.setattr(
        mcp_endpoint, "resolve_identity", AsyncMock(side_effect=UnauthenticatedError("Invalid key"))
    )
    response = await _skills_rpc(client, "skills/list")
    assert response.status_code == 401
    assert "result" not in response.json()
