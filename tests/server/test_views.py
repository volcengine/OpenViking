# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""View behavior at the HTTP and MCP boundaries."""

import asyncio
import json
import secrets
import sqlite3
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
    await api(
        "POST",
        "/views",
        view=False,
        content=b'{"view":{"Name":"desk","Mounts":[],"Mounts":[]}}',
        status=400,
    )
    for invalid in [
        [{"From": HOME + FILE}],
        [{"From": HOME, "Access": "RW"}],
        [{"From": HOME, "unsupported": True}],
        [{"From": HOME, "To": DOCS + "/../outside"}],
        [OWN, {"From": HOME}],
        [{"From": HOME}, OWN],
    ]:
        await create(invalid, status=400)
    await create([EXTERNAL[0]], status=403)
    await create([dict(EXTERNAL[0], Access="rw")], ["work"], status=403)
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


async def test_legacy_external_inherit_can_be_read_and_resubmitted(mixed):
    api, create = mixed
    saved = await api("GET", "/views/desk", view=False)
    store = api.state.view_store
    store.close()
    # The old writer stored inherit in both JSON columns, alongside the original grants.
    with sqlite3.connect(store.path) as db:
        definition, mounts = db.execute(
            "SELECT definition, mounts FROM ov_workspace_views"
        ).fetchone()
        legacy = json.loads(definition)
        table = json.loads(mounts)
        for spec in legacy["Mounts"]:
            spec["Access"] = "inherit"
        for mount in table:
            mount["access"] = "inherit"
        db.execute(
            "UPDATE ov_workspace_views SET definition=?, mounts=?",
            (json.dumps(legacy), json.dumps(table)),
        )

    assert await api("GET", "/views/desk", view=False) == saved
    uri = SHARED + "/work" + FILE
    assert await api("GET", "/content/read", params={"uri": uri}) == "ViewToken work"
    await api("POST", "/content/write", json={"uri": uri, "content": "bad"}, status=403)
    assert await create(saved["Mounts"], ["work", "shop"]) == saved


async def test_non_sqlite(client):
    assert (await client.get(BASE + "/views")).status_code == 400
    response = await client.get(BASE + "/fs/ls", params={"uri": "viking://"}, headers=SELECT)
    assert response.status_code == 400


async def test_read_and_write_use_only_visible_paths(mixed):
    api, create = mixed
    for name, uri in zip(
        ("assistant", "work", "shop"), [HOME, SHARED + "/work", SHARED + "/shop"], strict=True
    ):
        assert await api("GET", "/content/read", params={"uri": uri + FILE}) == "ViewToken " + name
        assert (await api("GET", "/fs/stat", params={"uri": uri + FILE}))["uri"] == uri + FILE
    work = SHARED + "/work"
    overview = await api("GET", "/content/overview", params={"uri": work})
    assert work + FILE in overview
    assert await api("GET", "/content/abstract", params={"uri": work})
    await create([OWN, *EXTERNAL], ["shop"], 403)
    for path in (SHARED + "/work" + FILE, SHARED + "/shop/new.md"):
        await api(
            "POST",
            "/content/write",
            status=403,
            json={"uri": path, "mode": "create", "content": "blocked"},
        )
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
    error = await api("DELETE", "/fs", view=False, params={"uri": alias}, status=400)
    assert error["code"] == "INVALID_URI"
    assert await api("GET", "/content/read", params={"uri": alias}) == "ViewToken assistant"


async def test_scoped_mutations(mixed):
    api, create = mixed
    await create([{"From": HOME}])
    dest = HOME + "/archive"
    await api("POST", "/fs/mkdir", json={"uri": dest})
    await api("POST", "/fs/mv", json={"from_uri": HOME + FILE, "to_uri": dest + FILE})
    outside = HOME + "-old" + FILE
    for method in ("mv", "cp"):
        await api(
            "POST", "/fs/" + method, json={"from_uri": dest + FILE, "to_uri": outside}, status=403
        )
    await api(
        "POST",
        "/content/batch-write",
        json={
            "root_uri": HOME,
            "operations": [
                {"uri": dest + FILE, "content": "overwrite"},
                {"uri": outside, "content": "outside"},
            ],
        },
        status=403,
    )
    assert await api("GET", "/content/read", params={"uri": dest + FILE}) == "ViewToken assistant"
    await create([{"From": HOME, "Access": "ro"}])
    await api("GET", "/fs/attrs", params={"uri": dest + FILE}, status=403)
    await api("POST", "/fs/mkdir", json={"uri": dest + "/blocked"}, status=403)


async def test_workspace_and_admin(mixed):
    api, create = mixed
    skill = {"data": "---\nname: probe\ndescription: Example\n---\nExample"}
    admin = ("/admin/bot/capabilities", "/admin/accounts/team/users/assistant/settings")
    for path in admin:
        await api("GET", path, view=False)
    await api(
        "POST", "/snapshot/commit", view=False, json={"message": "test", "paths": [HOME + FILE]}
    )
    for mounts, expected in [
        (ROOTS, 200),
        ([*ROOTS, EXTERNAL[0]], 200),
        ([OWN], 403),
        ([*ROOTS[:-1], dict(ROOTS[-1], Access="ro")], 403),
        ([*ROOTS[:-1], dict(ROOTS[-1], To="viking://config")], 403),
    ]:
        await create(mounts, ["work"] if EXTERNAL[0] in mounts else [])
        await api("GET", "/compile/capabilities", status=expected)
        await api("GET", "/watches", status=expected)
        await api("POST", "/skills/validate", json=skill, status=expected)
        await api("GET", "/snapshot/log", params={"paths": HOME + FILE}, status=expected)
        for path in admin:
            await api("GET", path, status=403)


async def test_traversal(mixed):
    api, _ = mixed
    expected = [HOME + FILE, SHARED + "/work" + FILE, SHARED + "/shop" + FILE]
    for uri, n in [("viking://", 0), (SHARED, 1), (SHARED + "/shop", 2)]:
        for operation, params in [
            ("glob", {"pattern": "**/notes.md"}),
            ("grep", {"pattern": "ViewToken", "strict": True}),
            ("grep", {"pattern": "ViewToken"}),
        ]:
            result = await api("POST", "/search/" + operation, json=dict(uri=uri, **params))
            hits = [hit if isinstance(hit, str) else hit["uri"] for hit in result["matches"]]
            assert sorted(hits) == sorted(expected[n:]), (operation, params, uri, result)
    result = await api("POST", "/search/glob", json={"pattern": "shared/*/notes.md"})
    assert sorted(result["matches"]) == sorted(expected[1:])
    for method in ("ls", "tree"):
        items = await api("GET", "/fs/" + method, params={"uri": SHARED, "include_abstract": False})
        assert {item["uri"] for item in items if item["isDir"]} == {
            SHARED + "/work",
            SHARED + "/shop",
        }
        if method == "tree":
            assert {item["uri"] for item in items if not item["isDir"]} == set(expected[1:])
        await api("GET", "/fs/" + method, params={"uri": SHARED, "include_tags": True}, status=400)
    for method in ("grep", "glob"):
        await api(
            "POST", "/search/" + method, json={"uri": [SHARED, SHARED], "pattern": "x"}, status=400
        )
        await api(
            "POST",
            "/search/" + method,
            json={"uri": DOCS, "pattern": "x", "tags": ["a=b"]},
            status=400,
        )


async def test_glob_trailing_globstar(mixed):
    api, _ = mixed
    work = SHARED + "/work"
    for pattern, expected in [
        ("**/work/**", [work + FILE]),
        ("*/work", [work + "/"]),
        ("shared/{shop,work}/**", [SHARED + "/shop" + FILE, work + FILE]),
    ]:
        result = await api("POST", "/search/glob", json={"uri": "viking://", "pattern": pattern})
        assert result["matches"] == expected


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
    api, create = mixed
    await create([*ROOTS, *EXTERNAL], ["work", "shop"])
    for uri in (SHARED, "viking://"):
        for route, options in (("ls", {}), ("ls", {"recursive": True}), ("tree", {})):
            params = dict(uri=uri, simple=True, **options)
            whole = await api("GET", "/fs/" + route, params=params)
            assert len(whole) >= 2
            for limit, offset in ((1, 1), (-1, 1), (-1, len(whole))):
                page = await api(
                    "GET", "/fs/" + route, params=dict(params, node_limit=limit, offset=offset)
                )
                end = offset + limit if limit > 0 else None
                assert page == whole[offset:end]


@pytest.mark.parametrize("method", ["find", "search"])
async def test_retrieval_projects_aliases_before_limiting(mixed, service, method):
    api, create = mixed

    async def hits(uri="", limit=100):
        result = await api(
            "POST",
            "/search/" + method,
            json={
                "query": "ViewToken",
                "target_uri": uri,
                "limit": limit,
                "level": [2],
                "score_threshold": -1,
            },
        )
        assert result["total"] == len(result["resources"])
        return [hit["uri"] for hit in result["resources"]]

    api.keys["foreign"] = await api.manager.create_account("external", "owner")
    remote = "viking://resources/public"
    await write(api, remote + FILE, "ViewToken remote", "foreign")
    await service.resources.wait_processed()
    mount = {"Account": "external", "From": remote, "To": DOCS}
    await create([OWN, *EXTERNAL, mount], ["work", "shop", "foreign"])
    expected = {HOME + FILE, SHARED + "/work" + FILE, SHARED + "/shop" + FILE, DOCS + FILE}
    assert set(await hits()) == expected
    assert await hits(SHARED + "/work") == [SHARED + "/work" + FILE]
    await create([OWN, {"From": HOME, "To": DOCS, "Access": "ro"}])
    assert set(await hits(limit=2)) == {HOME + FILE, DOCS + FILE}
    assert len(await hits(limit=1)) == 1
    await create([])
    assert await hits() == []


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

    async def tool(name, error_code=None, view=True, **arguments):
        params = {"name": name, "arguments": arguments}
        response = await api.client.post(
            "/mcp",
            headers={**headers, **SELECT} if view else headers,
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


async def test_mcp_mutations_validate_literals_before_expansion(mixed):
    api, _ = mixed
    async with mcp_tools(api) as tool:
        home = "viking://~/resources/personal"
        source = home + FILE
        alias = SHARED + "/work" + FILE
        for invalid in (
            source + "?query",
            source + "/%2e%2e/a",
            source + "%2fa",
            source + "?date={calendar:invalid}",
            home + "/../{calendar:invalid}/x",
            home + "/a%2fb/{calendar:invalid}",
        ):
            for name, args in [
                ("rm", {"uri": invalid}),
                ("mv", {"from_uri": invalid, "to_uri": source}),
                ("mv", {"from_uri": source, "to_uri": invalid}),
            ]:
                native = await tool(name, view=False, error_code="INVALID_URI", **args)
                assert native.startswith("INVALID_URI:")
                assert await tool(name, error_code="INVALID_URI", **args) == native

        await tool("rm", uri=alias + "?date={calendar:invalid}", error_code="INVALID_URI")
        for name, args in [("rm", {"uri": alias}), ("mv", {"from_uri": source, "to_uri": alias})]:
            error = await tool(name, error_code="PERMISSION_DENIED", **args)
            assert error == "PERMISSION_DENIED: Operation requires a mount at the original path"

        target = home + "/notes#1.md"
        await tool("mv", from_uri=source, to_uri=target)
        assert await api("GET", "/content/read", params={"uri": target}) == "ViewToken assistant"
        await tool("rm", uri=target)
        await api("GET", "/fs/stat", params={"uri": target}, status=404)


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
            ("viking://notes/a{b}/{calendar:invalid}", "INVALID_URI"),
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


async def check_task_access(api, kind, task_id, status):
    await api("GET", "/tasks/" + task_id, params={"include_events": True}, status=status)
    for page in ({}, {"pagination": "cursor", "limit": 1}):
        result = await api("GET", "/tasks", params={"task_type": kind, **page}, status=status)
        if status == 200:
            rows = result["items"] if page else result
            assert rows[0]["task_id"] == task_id


@pytest.mark.parametrize("scope", ["sessions", "events", "all"])
async def test_directory_task_access_follows_replaced_view(users, scope):
    api, create = users
    tracker = get_task_tracker()
    owner = {"account_id": "team", "user_id": "assistant"}
    await create([])
    body = {"task_type": "directory_expire", "args": {"scope": scope, "older_than": "1d"}}
    await api("POST", "/tasks/emit", json=body, status=403)
    assert not await api("GET", "/tasks", view=False)

    sessions = ["sessions"]
    events = ["memories/events", "peers"]
    for roots, allowed in [
        (sessions, scope == "sessions"),
        (events, scope == "events"),
        (sessions + events, True),
    ]:
        task = await tracker.create(
            "directory_expire", "directory_task", meta={"scope": scope}, **owner
        )
        await tracker.start(task.task_id, **owner)
        await create([{"From": f"viking://user/assistant/{p}"} for p in roots])
        status = 200 if allowed else 403
        await check_task_access(api, task.task_type, task.task_id, status)
        path = "/tasks/" + task.task_id
        await api("POST", path + "/cancel", status=status)
        actual = (await api("GET", path, view=False))["status"]
        if allowed:
            assert actual in ("cancelling", "cancelled")
        else:
            assert actual == "running"


async def test_legacy_task_without_target_requires_all_native_roots(users):
    api, create = users
    task = await get_task_tracker().create("add_skill", account_id="team", user_id="assistant")
    await create([OWN])
    await check_task_access(api, task.task_type, task.task_id, 403)
    await create(ROOTS)
    await check_task_access(api, task.task_type, task.task_id, 200)


@pytest.mark.parametrize("kind", ["add_resource", "add_skill", "pack_import"])
@pytest.mark.parametrize("full", [False, True])
async def test_task_progress_uses_submitted_scope(users, service, monkeypatch, kind, full):
    import threading

    from openviking.server.temp_upload_store import TempUploadStore
    from tests.utils.ovpack import build_ovpack_bytes

    api, create = users
    parent = "viking://resources/project"
    await write(api, parent + FILE, "seed")
    if kind == "add_skill":
        parent = "viking://user/assistant/skills"
        endpoint = "/skills"
        body = {"data": "---\nname: demo\ndescription: A demo\n---\n# Demo\n", "wait": False}
        worker, method = service.resources._skill_processor, "process_skill"
    else:
        if kind == "pack_import":
            service.pack_tasks.upload_store = TempUploadStore.build(api.state.config)
            endpoint, file = "/pack/import", ("demo.ovpack", build_ovpack_bytes())
            worker, method = service.pack, "import_ovpack"
        else:
            endpoint, file = "/resources", ("guide.md", b"# Guide")
            worker, method = service.resources, "execute_add_resource_job"
        upload = await api(
            "POST",
            "/resources/temp_upload",
            view=False,
            files={"file": file},
            data={"upload_mode": "shared"},
        )
        body = {"temp_file_id": upload["temp_file_id"], "parent": parent, "wait": False}
        if kind == "add_resource":
            body["args"] = {"parse_mode": "no_split"}

    scope = [{"From": parent}]
    params = {"task_type": kind}
    if kind != "add_skill" and not full:
        # A denied submission must leave the same upload usable after access is granted.
        await create([])
        await api("POST", endpoint, json=body, status=403)
        assert not await api("GET", "/tasks", view=False, params=params)

    await create(ROOTS if full else scope)
    if kind == "add_skill" and not full:
        await api("POST", endpoint, json=body, status=403)
        assert not await api("GET", "/tasks", view=False, params=params)
        return

    started, release = threading.Event(), threading.Event()
    process = getattr(worker, method)

    async def held(*args, **kwargs):
        started.set()
        assert await asyncio.to_thread(release.wait, 15)
        return await process(*args, **kwargs)

    monkeypatch.setattr(worker, method, held)
    submit = asyncio.create_task(api("POST", endpoint, json=body))
    try:
        assert await asyncio.to_thread(started.wait, 10)
        (task,) = await api("GET", "/tasks", view=False, params=params)
        path = "/tasks/" + task["task_id"]

        await check_task_access(api, kind, task["task_id"], 200)
        await create([])
        await check_task_access(api, kind, task["task_id"], 403)
        await api("POST", path + "/cancel", status=403)
        await create(scope)
        await check_task_access(api, kind, task["task_id"], 200)
        if kind == "pack_import":
            # The native task type does not support cancellation.
            await api("POST", path + "/cancel", status=412)
    finally:
        release.set()
        await submit
    for _ in range(200):
        task = await api("GET", path)
        if task["status"] in ("completed", "failed", "cancelled"):
            break
        await asyncio.sleep(0.05)
    assert task["status"] == "completed"
    await check_task_access(api, kind, task["task_id"], 200)
