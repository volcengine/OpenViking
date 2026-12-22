# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""View behavior at the HTTP and MCP boundaries."""

import json
import secrets
from contextlib import asynccontextmanager

import httpx
import pytest
import pytest_asyncio

from openviking.server.app import create_app
from openviking.server.auth.plugins import ApiKeyAuthPlugin
from openviking.server.config import ServerConfig
from openviking.server.dependencies import set_service
from openviking.service.task.tracker import get_task_tracker

pytestmark = pytest.mark.asyncio
BASE = "/api/v1"
SELECT = {"X-OpenViking-View": "desk"}
HOME = "viking://user/assistant/resources/personal"
DOCS = "viking://docs"
SHARED = "viking://shared"
FILE = "/notes.md"
OWN = {"From": "viking://user"}
ROOTS = [{"From": "viking://" + name} for name in ("user", "agent", "resources", "system")]
EXTERNAL = [
    {"From": f"viking://user/{u}/resources/published", "To": SHARED + "/" + u, "Access": "ro"}
    for u in ("work", "shop")
]


@pytest_asyncio.fixture
async def users(service, tmp_path):
    config = ServerConfig(
        root_api_key=secrets.token_hex(20),
        account_store={"provider": "sqlite", "params": {"path": str(tmp_path / "accounts.db")}},
    )
    app = create_app(config=config, service=service)
    set_service(service)
    plugin = ApiKeyAuthPlugin()
    await plugin.initialize(app, service, config)
    app.state.auth_plugin = plugin
    keys = {"root": config.root_api_key}
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:

        async def api(method, path, user="assistant", view=True, status=200, **kwargs):
            headers = {"X-API-Key": keys[user]}
            if view:
                headers.update(SELECT)
            response = await client.request(method, BASE + path, headers=headers, **kwargs)
            assert response.status_code == status, response.text[:300]
            return response.json()["error"] if status >= 400 else response.json().get("result")

        async def create(mounts, source=(), status=200):
            body = {
                "view": {"Name": "desk", "Mounts": mounts},
                "source_keys": [keys[k] for k in source],
            }
            return await api("POST", "/views", view=False, json=body, status=status)

        try:
            team = {"account_id": "team", "admin_user_id": "boss"}
            account = await api("POST", "/admin/accounts", "root", view=False, json=team)
            keys["boss"] = account["user_key"]
            for user in ("assistant", "work", "shop"):
                result = await api(
                    "POST", "/admin/accounts/team/users", "boss", view=False, json={"user_id": user}
                )
                keys[user] = result["user_key"]
            api.manager = app.state.api_key_manager
            api.client = client
            api.state = app.state
            api.keys = keys
            yield api, create
        finally:
            if hasattr(app.state, "view_store"):
                app.state.view_store.close()
            await plugin.shutdown()


async def write(api, uri, content, user="assistant"):
    await api(
        "POST",
        "/content/write",
        user,
        view=False,
        json={"uri": uri, "mode": "create", "content": content, "wait": True},
    )


@pytest_asyncio.fixture
async def mixed(users, service):
    api, create = users
    await write(api, HOME + FILE, "ViewToken assistant")
    for user, mount in zip(("work", "shop"), EXTERNAL, strict=True):
        await write(api, mount["From"] + FILE, "ViewToken " + user, user)
    await write(api, "viking://user/work/resources/private" + FILE, "ViewToken private", "work")
    await service.resources.wait_processed()
    await create([OWN, *EXTERNAL], ["work", "shop"])
    return users


async def test_definition_replacement_is_atomic_and_private(mixed, caplog):
    api, create = mixed
    old = await api("GET", "/views/desk", view=False)
    assert old["Mounts"][0] == dict(OWN, To="viking://user", Access="inherit", Account="team")
    assert await api("GET", "/views", user="shop", view=False) == []
    await api("GET", "/fs/ls", params={"uri": "viking://"}, user="work", status=400)
    for invalid in [
        [{"From": HOME + FILE}],
        [{"From": HOME, "unsupported": True}],
        [OWN, {"From": HOME}],
        [{"From": HOME}, OWN],
    ]:
        await create(invalid, status=400)
    await create([EXTERNAL[0]], status=403)
    assert await api("GET", "/views/desk", view=False) == old
    path = api.state.view_store.path
    db = b"".join(file.read_bytes() for file in path.parent.glob(path.name + "*"))
    assert db
    evidence = db + caplog.text.encode() + json.dumps(old).encode()
    assert not any(key.encode() in evidence for key in api.keys.values())
    await create([])
    assert await api("GET", "/fs/ls", params={"uri": "viking:///"}) == []
    await api("DELETE", "/views/desk", view=False)
    assert await api("GET", "/views", view=False) == []


async def test_access_follows_source_even_when_target_looks_local(mixed):
    api, create = mixed
    api.keys["remote"] = await api.manager.create_account("external", "owner")
    private = {"From": EXTERNAL[0]["From"], "To": HOME}
    public = {"From": "viking://resources", "Account": "external", "To": DOCS}
    local = {"From": HOME, "To": EXTERNAL[0]["From"]}
    sources = ["work", "remote"]
    saved = await create([local, private, public], sources)
    assert [m["Access"] for m in saved["Mounts"]] == ["inherit", "ro", "ro"]

    for mount in (private, public):
        error = await create([dict(mount, Access="inherit")], sources, status=400)
        assert error["code"] == "INVALID_ARGUMENT"
        assert error["message"] == "Use Access: ro for external mounts"
        error = await create([dict(mount, Access="rw")], sources, status=403)
        assert error["code"] == "PERMISSION_DENIED"
        assert error["message"] == "External mounts are read-only"

    api.state.view_store.close()
    assert await api("GET", "/views/desk", view=False) == saved
    assert await api("GET", "/content/read", params={"uri": HOME + FILE}) == "ViewToken work"
    await api("POST", "/content/write", json={"uri": HOME + FILE, "content": "bad"}, status=403)
    assert await create(saved["Mounts"], sources) == saved


async def test_non_sqlite(client):
    assert (await client.get(BASE + "/views")).status_code == 400
    response = await client.get(BASE + "/fs/ls", params={"uri": "viking://"}, headers=SELECT)
    assert response.status_code == 400


async def test_read_and_write_use_only_visible_paths(mixed):
    api, create = mixed
    work = SHARED + "/work"
    assert await api("GET", "/content/read", params={"uri": work + FILE}) == "ViewToken work"
    assert (await api("GET", "/fs/stat", params={"uri": work + FILE}))["uri"] == work + FILE
    assert work + FILE in await api("GET", "/content/overview", params={"uri": work})
    await create([{"From": HOME, "To": DOCS, "Access": "rw"}])
    await api("GET", "/content/read", status=403, params={"uri": HOME + FILE})
    result = await api(
        "POST",
        "/content/write",
        json={"uri": DOCS + FILE, "mode": "replace", "content": "updated", "wait": True},
    )
    assert result["uri"] == DOCS + FILE
    assert await api("GET", "/content/read", view=False, params={"uri": HOME + FILE}) == "updated"


async def test_native_operations_distinguish_aliases_from_invalid_paths(mixed):
    api, create = mixed
    await create([OWN, {"From": HOME, "To": DOCS, "Access": "rw"}, EXTERNAL[0]], ["work"])
    alias = DOCS + FILE
    native = HOME + FILE
    for path in (DOCS, alias, SHARED, SHARED + "/work/missing.md"):
        error = await api("DELETE", "/fs", params={"uri": path}, status=403)
        assert error["code"] == "PERMISSION_DENIED"
        assert error["message"] == "Operation requires a mount at the original path"
        assert error["details"]["resource"] == path

    await api("DELETE", "/resources", params={"uri": alias}, status=403)
    await api("POST", "/fs/mkdir", json={"uri": DOCS + "/new"}, status=403)
    for operation in ("cp", "mv"):
        for source, target in ((alias, native), (native, alias)):
            body = {"from_uri": source, "to_uri": target}
            error = await api("POST", "/fs/" + operation, json=body, status=403)
            assert error["details"]["resource"] == alias

    for uri in (SHARED + "/missing", "viking://temp/a", DOCS + "/../a", HOME + "/../a"):
        error = await api("DELETE", "/fs", params={"uri": uri}, status=400)
        assert error["code"] == "INVALID_URI"
    assert await api("GET", "/content/read", params={"uri": alias}) == "ViewToken assistant"


async def test_scoped_mutations(mixed):
    api, create = mixed
    await create([{"From": HOME}])
    dest = HOME + "/archive"
    await api("POST", "/fs/mkdir", json={"uri": dest})
    await api("POST", "/fs/mv", json={"from_uri": HOME + FILE, "to_uri": dest + FILE})
    outside = HOME + "-old" + FILE
    await api("POST", "/fs/mv", json={"from_uri": dest + FILE, "to_uri": outside}, status=403)
    operations = [
        {"uri": dest + FILE, "content": "overwrite"},
        {"uri": outside, "content": "outside"},
    ]
    batch = {"root_uri": HOME, "operations": operations}
    await api("POST", "/content/batch-write", json=batch, status=403)
    assert await api("GET", "/content/read", params={"uri": dest + FILE}) == "ViewToken assistant"


async def test_workspace_and_admin(users):
    api, create = users
    for mounts, expected in [([OWN], 403), (ROOTS, 200)]:
        await create(mounts)
        await api("GET", "/compile/capabilities", status=expected)
        await api("GET", "/watches", status=expected)
        await api("GET", "/admin/bot/capabilities", status=403)


async def test_traversal(mixed):
    api, _ = mixed
    shop = SHARED + "/shop" + FILE
    work = SHARED + "/work" + FILE
    result = await api("POST", "/search/grep", json={"uri": SHARED, "pattern": "ViewToken"})
    assert {hit["uri"] for hit in result["matches"]} == {shop, work}
    for pattern, expected in [
        ("**/work/**", [work]),
        ("shared/{shop,work}/**", [shop, work]),
    ]:
        result = await api("POST", "/search/glob", json={"uri": "viking://", "pattern": pattern})
        assert result["matches"] == expected
    for method in ("grep", "glob"):
        await api(
            "POST", "/search/" + method, json={"uri": [SHARED, SHARED], "pattern": "x"}, status=400
        )


async def test_glob_deduplicates_before_limit_and_skips_revoked_tail(mixed):
    api, create = mixed
    root = "viking://resources/a/x"
    for uri in (root + FILE, root + "/a/x" + FILE):
        await write(api, uri, "hit")
    await create(
        [
            {"From": HOME, "To": "viking://a/a", "Access": "ro"},
            {"From": root, "To": "viking://a/x", "Access": "ro"},
            dict(EXTERNAL[0], To="viking://z/x"),
        ],
        ["work"],
    )
    await api.manager.regenerate_key("team", "work")
    query = {"uri": "viking://", "pattern": "**/x/**/notes.md", "node_limit": 2}
    result = await api("POST", "/search/glob", json=query)
    assert result["matches"] == ["viking://a/x/a/x" + FILE, "viking://a/x" + FILE]
    assert result["count"] == 2
    await api("POST", "/search/glob", json=dict(query, node_limit=3), status=403)


async def test_listing_pages_slice_the_merged_directory(mixed):
    api, _ = mixed
    params = {"uri": SHARED, "simple": True}
    whole = await api("GET", "/fs/ls", params=params)
    assert whole == [SHARED + "/shop", SHARED + "/work"]
    page = await api("GET", "/fs/ls", params=dict(params, node_limit=-1, offset=1))
    assert page == whole[1:]


@pytest.mark.parametrize("method", ["find", "search"])
async def test_retrieval_projects_aliases_before_limiting(mixed, method):
    api, create = mixed
    query = {"query": "ViewToken", "level": [2], "score_threshold": -1}
    result = await api("POST", "/search/" + method, json=query)
    assert {hit["uri"] for hit in result["resources"]} == {
        HOME + FILE,
        SHARED + "/work" + FILE,
        SHARED + "/shop" + FILE,
    }
    await create([OWN, {"From": HOME, "To": DOCS, "Access": "ro"}])
    result = await api("POST", "/search/" + method, json=dict(query, limit=2))
    assert {hit["uri"] for hit in result["resources"]} == {HOME + FILE, DOCS + FILE}


async def test_context_only_uses_native_directories(mixed):
    api, create = mixed

    async def entries(view):
        data = await api(
            "POST",
            "/search/search",
            view=view,
            json={"query": "ViewToken", "mode": "context", "score_threshold": 0},
        )
        return [item["uri"] for item in data["entries"]]

    assert await entries(True) == await entries(False)
    await create(EXTERNAL, ["work", "shop"])
    assert await entries(True) == []


@asynccontextmanager
async def mcp_tools(api):
    from openviking.server.mcp_endpoint import mcp_lifespan

    headers = {
        "X-API-Key": api.keys["assistant"],
        "Accept": "application/json, text/event-stream",
    }

    async def tool(name, error_code=None, **arguments):
        params = {"name": name, "arguments": arguments}
        response = await api.client.post(
            "/mcp",
            headers={**headers, **SELECT},
            json={"jsonrpc": "2.0", "method": "tools/call", "id": 1, "params": params},
        )
        response.raise_for_status()
        events = [line[6:] for line in response.text.splitlines() if line.startswith("data: ")]
        result = (json.loads(events[0]) if events else response.json())["result"]
        assert result["isError"] == (error_code is not None)
        if error_code:
            assert result["structuredContent"]["error"]["code"] == error_code
        return result["content"][0]["text"]

    async with mcp_lifespan():
        yield tool


async def test_mcp_mutations_check_fixed_prefix_before_resolving_variables(users):
    from openviking.core.path_variables import resolve_path_variables

    api, create = users
    project = "viking://resources/project"
    await write(api, project + FILE, "original")
    year = resolve_path_variables("{calendar:year}")
    await create(
        [
            {"From": project},
            {"From": project, "To": "viking://notes/work"},
            {"From": project, "To": f"viking://notes/{year}"},
            {"From": project, "To": f"viking://{year}/docs"},
        ]
    )
    async with mcp_tools(api) as tool:
        for uri, code in [
            ("viking://nosuchroot/a/{calendar:invalid}", "INVALID_URI"),
            ("viking://notes/miss/{calendar:invalid}", "INVALID_URI"),
            (project + "/x?date={calendar:invalid}", "INVALID_URI"),
            ("viking://~/resources/../{calendar:invalid}", "INVALID_URI"),
            ("viking://{calendar:year}/docs/leaf", "PERMISSION_DENIED"),
            ("viking://notes/{calendar:year}/leaf", "PERMISSION_DENIED"),
        ]:
            await tool("rm", uri=uri, error_code=code)
            await tool("mv", from_uri=uri, to_uri=project + "/new.md", error_code=code)
            await tool("mv", from_uri=project + FILE, to_uri=uri, error_code=code)

    assert await api("GET", "/content/read", params={"uri": project + FILE}) == "original"


async def test_mcp_projection_and_revocation(mixed):
    api, _ = mixed
    async with mcp_tools(api) as tool:
        work = SHARED + "/work" + FILE
        assert work in await tool("grep", uri="viking://", pattern="ViewToken")
        assert work in await tool("glob", uri=SHARED, pattern="work/**")
        await tool(
            "edit", uri=work, old_string="work", new_string="edited", error_code="PERMISSION_DENIED"
        )
        await tool("edit", uri=HOME + FILE, old_string="assistant", new_string="edited", wait=True)
        assert (
            await api("GET", "/content/read", view=False, params={"uri": HOME + FILE})
            == "ViewToken edited"
        )
        await api.manager.regenerate_key("team", "work")
        partial = await tool("read", uris=[work, SHARED + "/shop" + FILE])
        assert "ViewToken shop" in partial and "expired" in partial


async def test_directory_task_access_follows_replaced_view(users):
    api, create = users
    owner = {"account_id": "team", "user_id": "assistant"}
    tracker = get_task_tracker()
    task = await tracker.create(
        "directory_expire", "directory_task", meta={"scope": "sessions"}, **owner
    )
    await tracker.start(task.task_id, **owner)
    path = "/tasks/" + task.task_id
    await create([])
    await api("GET", path, status=403)
    await api("POST", path + "/cancel", status=403)
    assert (await api("GET", path, view=False))["status"] == "running"
    await create([{"From": "viking://user/assistant/sessions"}])
    assert (await api("GET", path))["status"] == "running"
    await api("POST", path + "/cancel")
    assert (await api("GET", path))["status"] in ("cancelling", "cancelled")
