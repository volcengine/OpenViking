# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
import secrets
from pathlib import Path

import httpx
import pytest
import pytest_asyncio

from openviking.server.app import create_app
from openviking.server.auth.plugins import ApiKeyAuthPlugin
from openviking.server.config import ServerConfig
from openviking.server.dependencies import set_service
from openviking.service.deletion.service import setup_deletion

BASE = "/api/v1"
V = BASE + "/views"
SELECT = {"X-OpenViking-View": "desk"}


@pytest_asyncio.fixture
async def users(service, tmp_path: Path):
    cfg = ServerConfig(
        root_api_key=secrets.token_hex(20),
        account_store={"provider": "sqlite", "params": {"path": str(tmp_path / "accounts.db")}},
    )
    app = create_app(config=cfg, service=service)
    set_service(service)
    plugin = ApiKeyAuthPlugin()
    await plugin.initialize(app, service, cfg)
    app.state.auth_plugin = plugin
    app.state.deletion_service = await setup_deletion(
        service=service, manager=app.state.api_key_manager
    )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://testserver"
    ) as client:

        async def post(key, path, body):
            reply = await client.post(
                BASE + "/admin/" + path, headers={"X-API-Key": key}, json=body
            )
            assert reply.status_code == 200, reply.text[:150] if reply.status_code != 200 else ""
            return reply.json()["result"]["user_key"]

        admin = await post(
            cfg.root_api_key, "accounts", {"account_id": "team", "admin_user_id": "boss"}
        )
        keys = {
            user: await post(admin, "accounts/team/users", {"user_id": user})
            for user in ("assistant", "work", "shop")
        }
        keys["boss"] = admin

        async def foreign():
            keys["foreign"] = await post(
                cfg.root_api_key, "accounts", {"account_id": "external", "admin_user_id": "owner"}
            )

        async def tool(name, fail=False, blocks=False, view=True, **params):
            import json

            response = await client.post(
                "/mcp",
                headers={
                    **(SELECT if view else {}),
                    "X-API-Key": keys["assistant"],
                    "accept": "application/json, text/event-stream",
                },
                json={
                    "jsonrpc": "2.0",
                    "method": "tools/call",
                    "id": 1,
                    "params": {"name": name, "arguments": params},
                },
            )
            assert response.status_code == 200, response.text[:200]
            messages = [
                json.loads(line[6:])
                for line in response.text.splitlines()
                if line.startswith("data: ")
            ]
            output = (messages[0] if messages else response.json())["result"]
            assert output["isError"] == fail, output
            return output["content"] if blocks else output["content"][0]["text"]

        async def api(method, path, user="assistant", view=True, status=200, **kw):
            headers = {"X-API-Key": keys[user]}
            if view:
                headers.update(SELECT)
            if peer := kw.pop("peer", None):
                headers["X-OpenViking-Actor-Peer"] = peer
            res = await client.request(method, BASE + path, headers=headers, **kw)
            if status is None:
                return (
                    res.status_code,
                    res.json().get("result"),
                    (res.json().get("error") or {}).get("code"),
                )
            assert res.status_code == status, (res.status_code, res.text[:300])
            return res.json().get("result")

        async def create(mounts, source=(), status=200, user="assistant"):
            return await api(
                "POST",
                "/views",
                user,
                False,
                status,
                json={
                    "view": {"Name": "desk", "Mounts": mounts},
                    "source_keys": [keys[k] for k in source],
                },
            )

        try:
            api.client = client
            api.contains_key = lambda data: any(k.encode() in data for k in keys.values())
            api.state = app.state
            api.tool = tool
            api.foreign = foreign
            api.manager = app.state.api_key_manager
            yield api, create
        finally:
            if hasattr(app.state, "view_store"):
                app.state.view_store.close()
            await plugin.shutdown()


@pytest.mark.asyncio
async def test_view_lifecycle(users):
    api, create = users
    await create([])
    await api("GET", "/views/desk", view=False)
    assert await api("GET", "/views", user="shop", view=False) == []
    await api("GET", "/fs/ls", params={"uri": "viking://"}, user="work", status=400)
    await create([{"From": "viking://user"}])
    await create(
        [{"From": "viking://user"}, {"From": "viking://resources", "To": "viking://user/x"}],
        status=400,
    )
    assert (await api("GET", "/views/desk", view=False))["Mounts"] == [
        {"From": "viking://user", "To": "viking://user", "Access": "inherit", "Account": "team"}
    ]
    await api("DELETE", "/views/desk", view=False)
    assert await api("GET", "/views", view=False) == []


@pytest.mark.asyncio
async def test_non_sqlite(client):
    r = await client.get(V)
    assert r.status_code == 400
    r = await client.get(BASE + "/fs/ls", params={"uri": "viking://"}, headers=SELECT)
    assert r.status_code == 400


HOME = "viking://user/assistant/resources/personal"
DOCS = "viking://docs"
SHARED = "viking://shared"
OWN = {"From": "viking://user"}
EXTERNAL = [
    {"From": f"viking://user/{u}/resources/published", "To": SHARED + "/" + u, "Access": "ro"}
    for u in ("work", "shop")
]
FILE = "/notes.md"


@pytest_asyncio.fixture
async def mixed(users, service):
    api, create = users
    for user, root in zip(
        ("assistant", "work", "shop", "work"),
        [HOME, *[m["From"] for m in EXTERNAL], "viking://user/work/resources/private"],
        strict=True,
    ):
        await api(
            "POST",
            "/content/write",
            user,
            False,
            json={
                "uri": root + FILE,
                "mode": "create",
                "content": "ViewToken " + user,
                "wait": True,
            },
        )
    await service.resources.wait_processed()
    await create([OWN, *EXTERNAL], ["work", "shop"])
    return users


@pytest.mark.asyncio
async def test_bind(mixed):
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


@pytest.mark.asyncio
async def test_traversal(mixed):
    api, create = mixed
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


@pytest.mark.asyncio
async def test_retrieval(mixed):
    api, create = mixed
    expected = {HOME + FILE, SHARED + "/work" + FILE, SHARED + "/shop" + FILE}
    for method in ("find", "search"):

        async def hits(uri="", limit=100, status=200, method=method, **options):
            result = await api(
                "POST",
                "/search/" + method,
                json=dict(
                    query="ViewToken",
                    target_uri=uri,
                    limit=limit,
                    level=[2],
                    score_threshold=-1,
                    **options,
                ),
                status=status,
            )
            if status == 200:
                assert result["total"] == len(result["resources"])
                return [hit["uri"] for hit in result["resources"]]

        await create([OWN, *EXTERNAL], ["work", "shop"])
        assert set(await hits()) == expected
        assert set(await hits("viking://")) == expected
        assert await hits(SHARED + "/work") == [SHARED + "/work" + FILE]
        await hits(DOCS, tags=["x=y"], status=400)
        await create([OWN, {"From": HOME, "To": DOCS, "Access": "ro"}])
        assert set(await hits(limit=2)) == {HOME + FILE, DOCS + FILE}
        assert len(await hits(limit=1)) == 1
        assert await hits(DOCS) == [DOCS + FILE]
        await create([])
        assert await hits() == []


@pytest.mark.asyncio
async def test_mcp(mixed):
    from openviking.server.mcp_endpoint import mcp_lifespan

    api, _ = mixed
    async with mcp_lifespan():
        assert "ViewToken work" in await api.tool("read", uri=SHARED + "/work" + FILE)
        assert SHARED + "/shop" + FILE in await api.tool("glob", uri=SHARED, pattern="**/notes.md")
        assert SHARED + "/work" + FILE in await api.tool(
            "grep", uri="viking://", pattern="ViewToken"
        )
        assert SHARED + "/work" + FILE in await api.tool("glob", pattern="**/notes.md")
        assert SHARED + "/shop" + FILE in await api.tool("grep", uri=SHARED, pattern="ViewToken")
        assert "work" in await api.tool("list", uri=SHARED)
        assert "notes.md" in await api.tool("tree", uri=SHARED)
        await api.tool(
            "edit", uri=HOME + FILE, old_string="missing", new_string="edited", fail=True
        )
        await api.tool("edit", uri=HOME + FILE, old_string="s", new_string="edited", fail=True)
        await api.tool(
            "edit", uri=SHARED + "/work" + FILE, old_string="work", new_string="edited", fail=True
        )
        await api.tool(
            "edit", uri=HOME + FILE, old_string="assistant", new_string="edited", wait=True
        )
        assert (
            await api("GET", "/content/read", view=False, params={"uri": HOME + FILE})
            == "ViewToken edited"
        )
        await api.tool(
            "edit", uri=HOME + FILE, old_string="e", new_string="E", replace_all=True, wait=True
        )
        assert (
            await api("GET", "/content/read", view=False, params={"uri": HOME + FILE})
            == "ViEwTokEn EditEd"
        )
        await api.manager.regenerate_key("team", "work")
        partial = await api.tool("read", uris=[SHARED + "/work" + FILE, SHARED + "/shop" + FILE])
        assert "ViewToken shop" in partial and "expired" in partial
        await api.tool("read", uris=[SHARED + "/work" + FILE] * 2, fail=True)


@pytest.mark.asyncio
async def test_cutoff(mixed, monkeypatch):
    api, create = mixed
    await create(list(reversed(EXTERNAL)), ["shop", "work"])
    await api.manager.regenerate_key("team", "work")
    seen = []
    original = api.manager.view_source

    async def count(account, user):
        seen.append(user)
        return await original(account, user)

    monkeypatch.setattr(api.manager, "view_source", count)
    assert len(await api("GET", "/fs/ls", params={"uri": SHARED, "include_abstract": False})) == 2
    assert not seen
    for method, path, args in [
        ("GET", "/fs/tree", {}),
        ("GET", "/fs/ls", {"recursive": True}),
        ("POST", "/search/grep", {"pattern": "ViewToken"}),
        ("POST", "/search/glob", {"pattern": "**/notes.md"}),
    ]:
        for limit, status in [(1, 200), (50, 403)]:
            seen.clear()
            await api(
                method,
                path,
                status=status,
                **{
                    "params" if method == "GET" else "json": dict(
                        uri=SHARED, node_limit=limit, **args
                    )
                },
            )
            if limit == 1:
                assert "work" not in seen
            else:
                assert seen == ["shop", "work"]
    await create([*EXTERNAL], ["shop", "work"], 403)
    await create([EXTERNAL[1]], ["shop"])


@pytest.mark.asyncio
async def test_accounts(mixed, service, monkeypatch):
    from openviking.config.embedding import AccountEmbeddingProvider

    api, create = mixed
    await api.foreign()
    remote = "viking://resources/public"
    await api(
        "POST",
        "/content/write",
        "foreign",
        False,
        json={"uri": remote + FILE, "mode": "create", "content": "ViewToken remote", "wait": True},
    )
    await service.resources.wait_processed()
    await create(
        [OWN, *EXTERNAL, {"Account": "external", "From": remote, "To": DOCS}],
        ["work", "shop", "foreign"],
    )
    assert await api("GET", "/content/read", params={"uri": DOCS + FILE}) == "ViewToken remote"
    calls = []
    embed = AccountEmbeddingProvider.embed

    async def counted(self, account_id, content, *, is_query=False):
        if is_query:
            calls.append(account_id)
        return await embed(self, account_id, content, is_query=is_query)

    monkeypatch.setattr(AccountEmbeddingProvider, "embed", counted)
    for method in ("find", "search"):
        calls.clear()
        result = await api(
            "POST",
            "/search/" + method,
            json={"query": "ViewToken", "level": [2], "limit": 100, "score_threshold": -1},
        )
        assert {hit["uri"] for hit in result["resources"]} == {
            HOME + FILE,
            SHARED + "/work" + FILE,
            SHARED + "/shop" + FILE,
            DOCS + FILE,
        }
        assert len(calls) == 1, calls


@pytest.mark.asyncio
async def test_session_plans(mixed, service, monkeypatch):
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    api, create = mixed
    await create(EXTERNAL, ["work", "shop"])
    session = SimpleNamespace(
        load=AsyncMock(),
        get_context_for_search=AsyncMock(return_value={"latest_archive_overview": "previous"}),
    )
    completion = AsyncMock(return_value='{"queries":[{"query":"ViewToken"}]}')
    planner = SimpleNamespace(model="local", get_completion_async=completion)
    monkeypatch.setattr(service.sessions, "session", lambda *_: session)
    fs = service.viking_fs
    monkeypatch.setattr(fs._vlm_resolver, "get_query_planner", AsyncMock(return_value=planner))
    monkeypatch.setattr(fs, "abstract", AsyncMock(side_effect=lambda uri, **kw: uri))
    for scope, count in [({}, 1), ({"context_type": "resource"}, 2)]:
        result = await api(
            "POST",
            "/search/search",
            json={
                "query": "notes",
                "session_id": "recent",
                "level": [2],
                "score_threshold": -1,
                **scope,
            },
        )
        assert {hit["uri"] for hit in result["resources"]} == {m["To"] + FILE for m in EXTERNAL}
        assert completion.await_count == count
        completion.reset_mock()


@pytest.mark.asyncio
async def test_signed_non_sqlite(client):
    from openviking.server.identity import Role
    from openviking.server.upload_token_store import download_token_store, upload_token_store

    for method, url, store in [
        ("GET", "/content/download", download_token_store),
        ("POST", "/resources/temp_upload", upload_token_store),
    ]:
        token, _ = store.issue("default", "default", 60, role=Role.USER, uri=HOME + FILE)
        result = await client.request(method, BASE + url, params={"token": token}, headers=SELECT)
        assert result.status_code == 400
        assert "SQLite" in result.json()["error"]["message"]


ROOTS = [{"From": "viking://" + name} for name in ("user", "agent", "resources", "system")]


@pytest.mark.asyncio
async def test_native(mixed):
    api, create = mixed
    await create(ROOTS)
    assert await api("GET", "/views", view=False) == ["desk"]
    api.state.view_store.close()
    for peer in (None, "p1", "p2"):
        for path, uri in [
            ("/content/read", "viking://~/resources/personal" + FILE),
            ("/fs/stat", HOME + FILE),
            ("/fs/ls", "viking://"),
            ("/fs/tree", HOME),
        ]:

            async def get(view, path=path, peer=peer, uri=uri):
                return await api("GET", path, view=view, peer=peer, params={"uri": uri})

            assert await get(True) == await get(False)
    for mode, text in (("create", "first"), ("replace", "next"), ("append", "plus")):
        await api(
            "POST",
            "/content/write",
            json={"uri": HOME + FILE, "mode": mode, "content": text, "wait": True},
        )
    assert await api("GET", "/content/read", view=False, params={"uri": HOME + FILE}) == "nextplus"
    await create([*ROOTS, *EXTERNAL], ["shop", "work"])
    for method, pattern in [("glob", "**/notes.md"), ("grep", "ViewToken")]:
        result = await api(
            "POST", "/search/" + method, json={"uri": "viking://", "pattern": pattern}
        )
        assert result["count"] == (3 if method == "glob" else 2), result
    await create([{"From": HOME, "Access": "ro"}])
    await api("POST", "/content/write", status=403, json={"uri": HOME + FILE, "content": "invalid"})
    await api("GET", "/content/download", status=403, params={"uri": HOME + FILE})


@pytest.mark.asyncio
async def test_unselected_and_cold(mixed, monkeypatch):
    api, _ = mixed
    store = api.state.view_store
    store.close()
    calls = []
    real = store.select

    def selected(key):
        calls.append(key[-1])
        return real(key)

    monkeypatch.setattr(store, "select", selected)
    for chosen in (False, True, True, False):
        assert (
            await api("GET", "/content/read", view=chosen, params={"uri": HOME + FILE})
            == "ViewToken assistant"
        )
    assert calls == ["desk", "desk"]


@pytest.mark.asyncio
async def test_joint_ranking(mixed, service, monkeypatch):
    from openviking_cli.retrieve import ContextType, FindResult, MatchedContext

    api, create = mixed
    await create([OWN, {"From": HOME, "To": DOCS}])
    for scores in ((0.1, 0.9), (0.9, 0.1)):

        async def ranked(scores=scores, **kw):
            data = [(HOME + FILE, v) for v in scores] + [(HOME + "/other.md", 0.5)]
            return FindResult(
                memories=[],
                skills=[],
                resources=[
                    MatchedContext(uri=u, context_type=ContextType.RESOURCE, score=score)
                    for u, score in data
                ],
            )

        monkeypatch.setattr(service.viking_fs, "search", ranked)
        result = await api("POST", "/search/search", json={"query": "x", "limit": 2})
        assert result["total"] == 2
        assert {(x["uri"], x["score"]) for x in result["resources"]} == {
            (HOME + FILE, 0.9),
            (DOCS + FILE, 0.9),
        }


@pytest.mark.asyncio
async def test_cache_by_definition(mixed, monkeypatch):
    from openviking.service.view.model import MountTable

    api, create = mixed
    source = EXTERNAL[0]["From"]
    await create(
        [OWN, *[{"From": source, "To": f"viking://subs/s{i}"} for i in range(10000)]], ["work"]
    )
    store = api.state.view_store
    store.close()
    builds = []
    real = MountTable.compile

    def observe(name, mounts):
        builds.append(len(mounts))
        return real(name, mounts)

    monkeypatch.setattr(MountTable, "compile", staticmethod(observe))

    async def unexpected(*args):
        raise AssertionError("Unrelated source authorization")

    monkeypatch.setattr(api.manager, "view_source", unexpected)
    for _ in range(3):
        assert (
            await api("GET", "/content/read", params={"uri": HOME + FILE}) == "ViewToken assistant"
        )
    assert builds == [10001]
    await create([])
    await api("GET", "/content/read", params={"uri": HOME + FILE}, status=403)
    assert builds == [10001, 0]


@pytest.mark.asyncio
async def test_context(mixed, service, monkeypatch):
    api, create = mixed

    async def context(view):
        return await api(
            "POST",
            "/search/search",
            view=view,
            json={"query": "ViewToken", "mode": "context", "score_threshold": 0},
        )

    original = await context(False)
    result = await context(True)
    assert [e["uri"] for e in result["entries"]] == [e["uri"] for e in original["entries"]]
    called = []

    async def unexpected(**kwargs):
        called.append(True)
        raise AssertionError("no eligible context directory")

    monkeypatch.setattr(service.viking_fs, "find", unexpected)
    for mounts in ([], EXTERNAL, [dict(EXTERNAL[0], To="viking://user/assistant/memories")]):
        await create(mounts, ["work", "shop"] if mounts else [])
        result = await context(True)
        assert result["entries"] == [] and not result["rendered"] and not result["digest"]
        assert result["stats"]
    assert not called


@pytest.mark.asyncio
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


@pytest.mark.asyncio
async def test_ingest_preflight(users, monkeypatch):
    from openviking.server.temp_upload_store import TempUploadStore
    from openviking.service.task.tracker import get_task_tracker

    api, create = users
    files = {
        "file": (
            "SKILL.md",
            "---\nname: probe\ndescription: example task\n---\n# probe",
            "text/markdown",
        )
    }
    uploaded = await api("POST", "/resources/temp_upload", view=False, files=files)
    token = uploaded["temp_file_id"]
    calls = []

    def observe(obj, name):
        real = getattr(obj, name)

        async def counted(*args, **kw):
            calls.append(name)
            return await real(*args, **kw)

        monkeypatch.setattr(obj, name, counted)

    observe(TempUploadStore, "resolve_for_consume")
    observe(get_task_tracker(), "create")
    await create([])
    for endpoint, args in [
        ("skills", {}),
        ("resources", {}),
        ("resources", {"to": "viking://resources/wiki"}),
        ("resources", {"parent": "viking://resources"}),
    ]:
        await api(
            "POST", "/" + endpoint, json={"temp_file_id": token, "wait": True, **args}, status=403
        )
    assert not calls
    await create([OWN])
    await api("POST", "/skills", json={"temp_file_id": token}, status=403)
    await api(
        "POST",
        "/resources",
        json={"path": "https://example.invalid/project", "to": HOME, "watch_interval": 10},
        status=403,
    )
    assert not calls
    await create(ROOTS)
    await api("POST", "/skills", json={"temp_file_id": token, "wait": True})
    assert "resolve_for_consume" in calls and "create" in calls
    await create([{"From": "viking://user/assistant/skills"}])
    uri = "viking://user/assistant/skills/probe/SKILL.md"
    original = await api("GET", "/content/read", params={"uri": uri})
    await api("PUT", "/skills/probe", json={"data": files["file"][1]}, status=403)
    await api("DELETE", "/skills/probe", status=403)
    assert await api("GET", "/content/read", params={"uri": uri}) == original
    await create(ROOTS)
    await api("PUT", "/skills/probe", json={"data": files["file"][1] + " updated", "wait": True})
    await api("DELETE", "/skills/probe")
    assert (await api("GET", "/skills/probe/audit"))["deleted"]


@pytest.mark.asyncio
async def test_saved_targets(mixed, service):
    from openviking.service.task.tracker import get_task_tracker

    api, create = mixed
    task = await get_task_tracker().create(
        "compile",
        resource_id=HOME,
        account_id="team",
        user_id="assistant",
        meta={"request": {"from": [HOME], "to": HOME, "skill": HOME + "/skill"}},
    )
    watch = await service.watch_manager.create_task(
        path="http://127.0.0.1:1/example",
        account_id="team",
        user_id="assistant",
        original_role="user",
        source_type="url",
        to_uri=HOME,
        watch_interval=86400,
    )
    job = "/tasks/" + task.task_id
    path = "/watches/" + watch.task_id
    await create([{"From": HOME, "Access": "ro"}])
    for method, route in [
        ("GET", job),
        ("POST", job + "/cancel"),
        ("GET", path),
        ("POST", path + "/trigger"),
        ("DELETE", path),
    ]:
        await api(method, route, status=403)
    await api("GET", "/watches", status=403)
    await api(
        "POST",
        "/compile",
        json={
            "from": [HOME],
            "to": HOME + "/out",
            "skill": "viking://user/assistant/skills/reader",
        },
        status=403,
    )
    await create([{"From": HOME}])
    assert (await api("GET", job))["status"] == task.to_dict()["status"]
    await api("GET", path, status=403)
    await create([*ROOTS, EXTERNAL[0]], ["work"])
    assert (await api("GET", path))["to_uri"] == HOME
    for target in (HOME + "/child", HOME + "-outside"):
        await service.watch_manager.create_task(
            path="http://127.0.0.1:1/example",
            account_id="team",
            user_id="assistant",
            original_role="user",
            source_type="url",
            to_uri=target,
            watch_interval=86400,
        )
    first = await api("GET", "/watches", params={"limit": 2})
    assert first["has_more"] and first["total"] == 3
    assert [task["to_uri"] for task in first["tasks"]] == [HOME + "-outside", HOME + "/child"]
    last = await api("GET", "/watches", params={"cursor": first["next_cursor"]})
    assert not last["has_more"] and last["total"] == 3
    assert [task["to_uri"] for task in last["tasks"]] == [HOME]
    await api("DELETE", path)


@pytest.mark.asyncio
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


@pytest.mark.asyncio
async def test_mcp_first_use(mixed, service, monkeypatch):
    from openviking.server.mcp_endpoint import mcp_lifespan

    api, _ = mixed
    events = []
    fingerprint = api.manager.view_source
    read = service.fs.read_visible

    async def recorded(account, user):
        events.append("check " + user)
        return await fingerprint(account, user)

    async def observe(uri, **kwargs):
        content = await read(uri, **kwargs)
        if uri.startswith(SHARED + "/work") and "revoked" not in events:
            events.append("revoked")
            await api.manager.regenerate_key("team", "shop")
        return content

    monkeypatch.setattr(api.manager, "view_source", recorded)
    monkeypatch.setattr(service.fs, "read_visible", observe)
    async with mcp_lifespan():
        result = await api.tool(
            "read",
            uris=[SHARED + "/" + user + FILE for user in ("work", "work", "shop", "work")],
        )
    assert events == ["check work", "revoked", "check shop"]
    assert "expired" in result and result.count("ViewToken work") == 3


@pytest.mark.asyncio
async def test_simple_virtual_listing_without_tasks():
    import asyncio
    from unittest.mock import patch

    from openviking.server.identity import RequestContext, Role
    from openviking.service.filesystem.service import FSService
    from openviking.service.view.model import Mount, MountTable, RequestView
    from openviking_cli.session.user_id import UserIdentifier

    paths = [f"{SHARED}/{i:04}" for i in range(1000)]
    table = MountTable.compile("desk", [Mount(HOME, p, "ro") for p in reversed(paths)])
    ctx = RequestContext(
        UserIdentifier("team", "assistant"), Role.USER, view=RequestView(table, None)
    )
    fs = FSService()
    with patch("asyncio.create_task", wraps=asyncio.create_task) as schedule:
        full = await fs.ls(SHARED, ctx, simple=True, node_limit=-1)
        page = await fs.ls(SHARED, ctx, simple=True, offset=500, node_limit=1, sort_by="mtime")
    schedule.assert_not_called()
    assert full.entries == paths and not full.has_more
    assert page.entries == paths[500:501] and page.has_more


@pytest.mark.asyncio
async def test_listing_projection(mixed):
    api, create = mixed
    await create(list(reversed(EXTERNAL)), ["work", "shop"])
    rows = await api(
        "GET",
        "/fs/ls",
        params={"uri": SHARED, "include_overview": True, "node_limit": -1, "offset": 1},
    )
    assert len(rows) == 1 and rows[0]["name"] == "work"
    assert SHARED + "/work" + FILE in rows[0]["overview"]
    original = rows[0]["overview"]
    for limit in [len(original) - 1, len(original), len(original) + 1]:
        rows = await api(
            "GET",
            "/fs/ls",
            params={
                "uri": SHARED,
                "include_overview": True,
                "overview_limit": limit,
                "node_limit": 1,
                "offset": 1,
            },
        )
        assert rows[0]["overview"] == (
            original if len(original) <= limit else original[: limit - 3] + "..."
        )
    await api.manager.regenerate_key("team", "shop")
    rows = await api("GET", "/fs/ls", params={"uri": SHARED, "offset": 1, "node_limit": 1})
    assert rows[0]["name"] == "work"
    await api("GET", "/fs/ls", params={"uri": SHARED, "include_overview": True}, status=403)


@pytest.mark.asyncio
async def test_reject_invalid_definition(mixed, caplog):
    import json

    api, create = mixed
    old = await api("GET", "/views/desk", view=False)
    await api(
        "POST",
        "/views",
        view=False,
        content=b'{"view":{"Name":"desk","Mounts":[],"Mounts":[]}}',
        status=400,
    )
    assert await api("GET", "/views/desk", view=False) == old
    for invalid, status in [
        ([{"From": HOME + FILE}], 400),
        ([{"From": HOME + "/missing"}], 404),
        ([{"From": HOME, "Account": None}], 400),
        ([{"From": HOME, "Access": "RW"}], 400),
        ([{"From": HOME, "To": DOCS + "/sub"}, {"From": HOME, "To": DOCS}], 400),
        ([dict(EXTERNAL[0], Access="rw")], 403),
        ([{"From": HOME, "unsupported": "test"}], 400),
        ([{"From": HOME, "To": DOCS + "/../outside"}], 400),
        ([{"From": "viking:///"}], 400),
        ([{"From": HOME, "To": "viking:////"}], 400),
        ([{"From": HOME, "To": DOCS + "//sub"}], 400),
        ([{"From": HOME.replace("/resources", "//resources")}], 400),
    ]:
        await create(invalid, ["work"], status)
        assert await api("GET", "/views/desk", view=False) == old
    path = api.state.view_store.path
    persisted = b"".join(f.read_bytes() for f in path.parent.glob(path.name + "*"))
    assert persisted
    assert not api.contains_key(persisted + caplog.text.encode() + json.dumps(old).encode())


@pytest.mark.asyncio
async def test_signed_selection(mixed):
    from openviking.server.identity import Role
    from openviking.server.upload_token_store import download_token_store, upload_token_store

    api, create = mixed

    async def transfer(store, status):
        download = store is download_token_store
        token, _ = store.issue(
            "team",
            "assistant",
            60,
            role=Role.USER,
            uri=HOME + FILE,
            to=HOME + "/upload",
            view_name="desk",
        )
        path = BASE + ("/content/download" if download else "/resources/temp_upload")
        req = api.client.get if download else api.client.post
        result = await req(path, params={"token": token})
        assert result.status_code == status
        assert (await req(path, params={"token": token})).status_code == 401
        if status == 200:
            assert result.content == b"ViewToken assistant"

    await transfer(download_token_store, 200)
    await create([{"From": HOME, "Access": "ro"}])
    await transfer(download_token_store, 403)
    await transfer(upload_token_store, 403)


@pytest.mark.asyncio
async def test_first_error_and_cancellation(mixed, service, monkeypatch):
    import asyncio

    from openviking.server.identity import RequestContext, Role
    from openviking.service.view.model import RequestView
    from openviking_cli.exceptions import InvalidArgumentError, PermissionDeniedError
    from openviking_cli.session.user_id import UserIdentifier

    api, create = mixed
    await create(
        [{"From": HOME, "To": SHARED + "/a"}, {"From": HOME, "To": SHARED + "/b"}, EXTERNAL[0]],
        ["work"],
    )
    table = api.state.view_store.select((api.state.view_store.owner("team", "assistant"), "desk"))

    async def run():
        ctx = RequestContext(
            UserIdentifier("team", "assistant"), Role.USER, view=RequestView(table, api.manager)
        )
        return await service.fs.grep(SHARED, "ViewToken", ctx, node_limit=100)

    active = []
    second = asyncio.Event()
    barrier = asyncio.Event()

    async def fail(scope, *args, **kwargs):
        assert scope == HOME
        if not active:
            active.append("first")
            await second.wait()
            raise InvalidArgumentError("first")
        second.set()
        raise PermissionDeniedError("second")

    async def block(scope, *args, **kwargs):
        assert scope == HOME
        active.append(scope)
        if len(active) == 2:
            second.set()
        try:
            await barrier.wait()
        finally:
            active.remove(scope)

    with monkeypatch.context() as m:
        m.setattr(service.viking_fs, "grep", fail)
        with pytest.raises(InvalidArgumentError, match="first"):
            await asyncio.wait_for(run(), 5)
        active.clear()
        second.clear()
        m.setattr(service.viking_fs, "grep", block)
        task = asyncio.create_task(run())
        await asyncio.wait_for(second.wait(), 5)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert not active
    assert (await run())["count"] == 3


@pytest.mark.asyncio
async def test_interleaved_aliases(mixed, service, monkeypatch):
    api, create = mixed
    await create(
        [dict(EXTERNAL[i % 2], To=SHARED + "/a" + str(i)) for i in range(4)], ["work", "shop"]
    )
    calls = []
    native = service.viking_fs.find

    async def counted(**kwargs):
        calls.append(kwargs["ctx"].user.user_id)
        return await native(**kwargs)

    monkeypatch.setattr(service.viking_fs, "find", counted)
    result = await api(
        "POST",
        "/search/find",
        json={"query": "ViewToken", "level": [2], "limit": 10, "score_threshold": -1},
    )
    assert {r["uri"] for r in result["resources"]} == {
        SHARED + "/a" + str(i) + FILE for i in range(4)
    }
    assert calls == ["work"]


@pytest.mark.asyncio
@pytest.mark.parametrize("method", ["find", "search"])
async def test_source_user_groups(mixed, service, monkeypatch, method):
    from openviking.config.embedding import AccountEmbeddingProvider
    from openviking_cli.exceptions import UnavailableError

    api, create = mixed
    source_users = ["work", "shop"]
    second = []
    for source_user, mount in zip(source_users, EXTERNAL, strict=True):
        source = mount["From"] + "-two"
        await api(
            "POST",
            "/content/write",
            source_user,
            False,
            json={"uri": source + FILE, "mode": "create", "content": "ViewToken two", "wait": True},
        )
        second.append({"From": source, "To": mount["To"] + "-two"})
    await service.resources.wait_processed()

    calls = []
    checks = []
    batch_calls = []
    queries = []
    native = getattr(service.viking_fs, method)
    fingerprint = api.manager.view_source
    batch_fingerprint = api.manager.view_sources
    embed = AccountEmbeddingProvider.embed

    async def count_query(self, account_id, content, *, is_query=False):
        if is_query:
            queries.append(account_id)
        return await embed(self, account_id, content, is_query=is_query)

    async def verify(account, user):
        checks.append(user)
        return await fingerprint(account, user)

    async def verify_batch(pairs):
        batch_calls.append([user for _, user in pairs])
        return await batch_fingerprint(pairs)

    async def counted(**kwargs):
        calls.append((kwargs["ctx"].user.user_id, kwargs["target_uri"]))
        return await native(**kwargs)

    async def query(status=200):
        return await api(
            "POST",
            "/search/" + method,
            json={"query": "ViewToken", "level": [2], "limit": 10, "score_threshold": -1},
            status=status,
        )

    monkeypatch.setattr(AccountEmbeddingProvider, "embed", count_query)
    monkeypatch.setattr(service.viking_fs, method, counted)
    monkeypatch.setattr(api.manager, "view_source", verify)
    monkeypatch.setattr(api.manager, "view_sources", verify_batch)
    for order in ((0, 2, 1, 3), (0, 1, 2, 3)):
        layout = [(*EXTERNAL, *second)[i] for i in order]
        layout.append(dict(EXTERNAL[0], To=SHARED + "/alias"))
        await create(layout, source_users)
        calls.clear()
        checks.clear()
        batch_calls.clear()
        queries.clear()
        result = await query()
        assert {r["uri"] for r in result["resources"]} == {m["To"] + FILE for m in layout}
        assert calls == [("work", [EXTERNAL[0]["From"], second[0]["From"]])]
        assert checks == []
        assert batch_calls == [source_users]
        assert queries == ["team"]

    async def fail(**kwargs):
        raise UnavailableError("index", "temporary outage")

    monkeypatch.setattr(service.viking_fs, method, fail)
    checks.clear()
    batch_calls.clear()
    await query(503)
    assert checks == []
    assert batch_calls == [source_users]


@pytest.mark.asyncio
async def test_native_dependencies(mixed):
    api, create = mixed
    await create([{"From": HOME}])
    for hidden in ("viking://user/assistant/settings/user_config.json", HOME + "2" + FILE):
        await api("GET", "/content/read", params={"uri": hidden}, status=403)
    await api("GET", "/content/read", params={"uri": "viking://temp/assistant/tmp.md"}, status=400)
    archive = HOME + "/archive"
    await api("POST", "/fs/mkdir", json={"uri": archive})
    assert (await api("GET", "/fs/stat", params={"uri": archive}, view=False))["isDir"]
    await api(
        "POST",
        "/content/batch-write",
        json={
            "root_uri": HOME,
            "operations": [
                {"uri": HOME + FILE, "content": "updated"},
                {"uri": HOME + "/batch.md", "mode": "create", "content": "inserted"},
            ],
        },
    )
    assert await api("GET", "/content/read", params={"uri": HOME + "/batch.md"}) == "inserted"
    await api("GET", "/fs/attrs", params={"uri": HOME + FILE})
    await api("POST", "/fs/cp", json={"from_uri": HOME + FILE, "to_uri": archive + FILE})
    await api("POST", "/fs/mv", json={"from_uri": archive + FILE, "to_uri": archive + "/moved.md"})
    await api("DELETE", "/fs", params={"uri": archive + "/moved.md", "wait": True})
    await api("GET", "/fs/stat", view=False, params={"uri": archive + "/moved.md"}, status=404)
    await create([{"From": HOME, "Access": "ro"}])
    await api("POST", "/fs/mkdir", json={"uri": HOME + "/blocked"}, status=403)
    await api("GET", "/fs/stat", params={"uri": HOME + "/blocked"}, view=False, status=404)
    assert await api("GET", "/content/read", params={"uri": HOME + FILE}) == "updated"


@pytest.mark.asyncio
async def test_inline_content(mixed):
    from openviking.server.mcp_endpoint import mcp_lifespan

    api, create = mixed
    async with mcp_lifespan():
        for mounts, source_users, path, text in [
            ([{"From": HOME}], [], HOME, "ViewToken assistant"),
            ([{"From": HOME, "To": DOCS}], [], DOCS, "ViewToken assistant"),
            ([EXTERNAL[0]], ["work"], SHARED + "/work", "ViewToken work"),
        ]:
            await create(mounts, source_users)
            for method in ("find", "search"):
                opts = {
                    "query": "ViewToken",
                    "target_uri": path,
                    "level": [2],
                    "read_content": True,
                    "score_threshold": -1,
                }
                result = await api("POST", "/search/" + method, json=opts)
                assert [(r["uri"], r.get("content")) for r in result["resources"]] == [
                    (path + FILE, text)
                ]
                assert text in await api.tool(
                    method, query="ViewToken", target_uri=path, read_content=True
                )


@pytest.mark.asyncio
async def test_signed_round_trip(mixed, service, monkeypatch):
    from openviking.server.mcp_endpoint import mcp_lifespan
    from openviking.server.upload_token_store import download_token_store, upload_token_store

    api, create = mixed
    issued = []

    def monitor(store):
        real = store.issue

        def observe(*args, **kwargs):
            result = real(*args, **kwargs)
            issued.append(result[0])
            return result

        monkeypatch.setattr(store, "issue", observe)

    monitor(upload_token_store)
    monitor(download_token_store)
    destination = HOME + "/mcp"
    async with mcp_lifespan():
        for mounts in ([], [{"From": HOME, "Access": "ro"}], [{"From": HOME, "To": DOCS}]):
            await create(mounts)
            await api.tool("download", uri=HOME + FILE, fail=True)
            await api.tool("add_resource", path="/fixture/ov.md", to=destination, fail=True)
            await api.tool("add_skill", path="/fixture/probe.zip", fail=True)
            assert len(issued) == 0
        await create(ROOTS)
        await api.tool("add_skill", path="/fixture/SKILL.md")
        await create([OWN])
        response = await api.client.post(
            BASE + "/resources/temp_upload",
            params={"token": issued.pop()},
            files={"file": ("SKILL.md", "---\nname: probe\ndescription: Example\n---\nExample")},
        )
        assert response.status_code == 403
        await api.tool(
            "add_resource", path="/fixture/ov.md", to=destination, watch_interval=5, fail=True
        )
        await api.tool("add_skill", path="/fixture/probe.zip", fail=True)
        assert not issued
        await create([{"From": HOME}])
        await api.tool("add_resource", path="/fixture/ov.md", to=destination)
        assert len(issued) == 1
        for status in (200, 401):
            response = await api.client.post(
                BASE + "/resources/temp_upload",
                params={"token": issued[0]},
                files={"file": ("ov.md", "uploaded", "text/markdown")},
            )
            assert response.status_code == status
        await service.resources.wait_processed()
        await api("GET", "/fs/stat", view=False, params={"uri": destination})


@pytest.mark.asyncio
async def test_glob_overlapping_suffixes_stop_before_revoked_mount(mixed):
    api, create = mixed
    root = "viking://resources/a/x"
    for uri in (root + FILE, root + "/a/x" + FILE):
        await api(
            "POST",
            "/content/write",
            view=False,
            json={"uri": uri, "content": "hit", "mode": "create", "wait": True},
        )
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


@pytest.mark.asyncio
async def test_glob_trailing_globstar(mixed):
    from openviking.server.mcp_endpoint import mcp_lifespan

    api, create = mixed
    await create([*ROOTS, *EXTERNAL], ["work", "shop"])
    work = SHARED + "/work"
    for pattern, expected in [
        ("*/work/**", [work + FILE]),
        ("**/work/**", [work + FILE]),
        ("*/work", [work + "/"]),
        ("shared/**", [SHARED + "/shop/", SHARED + "/shop" + FILE, work + "/", work + FILE]),
        ("shared/{shop,work}/**", [SHARED + "/shop" + FILE, work + FILE]),
    ]:
        for limit in (1, 100):
            body = {"uri": "viking://", "pattern": pattern, "node_limit": limit}
            result = await api("POST", "/search/glob", json=body)
            assert result["matches"] == expected[:limit]
            assert result["count"] == len(expected[:limit])
    async with mcp_lifespan():
        text = await api.tool("glob", uri=SHARED, pattern="work/**", node_limit=1)
        assert work + FILE in text


@pytest.mark.asyncio
async def test_glob_residuals(mixed):
    from openviking.server.mcp_endpoint import mcp_lifespan

    api, create = mixed
    async with mcp_lifespan():
        for pattern, expected in [
            ("**/work/notes.md", SHARED + "/work" + FILE),
            ("**/personal/notes.md", HOME + FILE),
            ("user/**/personal/notes.md", HOME + FILE),
            ("**/**/work/**/notes.md", SHARED + "/work" + FILE),
        ]:
            if expected == HOME + FILE:
                await create([{"From": HOME}])
            else:
                await create(EXTERNAL, ["work", "shop"])
            result = await api(
                "POST", "/search/glob", json={"uri": "viking://", "pattern": pattern}
            )
            assert result["matches"] == [expected]
            assert expected in await api.tool("glob", uri="viking://", pattern=pattern)
        await create([EXTERNAL[0], dict(EXTERNAL[1], To=SHARED + "/z-shop")], ["work", "shop"])
        await api.manager.regenerate_key("team", "shop")
        result = await api(
            "POST",
            "/search/glob",
            json={"uri": "viking://", "pattern": "**/work/notes.md", "node_limit": 1},
        )
        assert result["matches"] == [SHARED + "/work" + FILE]


@pytest.mark.asyncio
async def test_generated_navigation(mixed):
    from openviking.server.mcp_endpoint import mcp_lifespan

    api, create = mixed
    literal = "Reference to " + HOME + FILE + "\n- [notes](" + HOME + FILE + ")"
    await api(
        "POST",
        "/content/write",
        view=False,
        json={"uri": HOME + FILE, "mode": "replace", "content": literal, "wait": True},
    )
    await create([*EXTERNAL, {"From": HOME, "To": DOCS}], ["work", "shop"])
    async with mcp_lifespan():
        for raw in (False, True):
            uri = SHARED + "/work/.overview.md"
            for value in (
                await api("GET", "/content/read", params={"uri": uri, "raw": raw}),
                await api.tool("read", uri=uri, raw=raw),
            ):
                assert SHARED + "/work" + FILE in value
                assert EXTERNAL[0]["From"] + FILE not in value
            assert (
                await api("GET", "/content/read", params={"uri": DOCS + FILE, "raw": raw})
                == literal
            )
        assert (
            await api("GET", "/content/read", params={"uri": SHARED + "/work" + FILE})
            == "ViewToken work"
        )


@pytest.mark.asyncio
async def test_empty_queries(users, service, monkeypatch):
    from openviking.server.mcp_endpoint import mcp_lifespan

    api, create = users
    await create([])

    async def unexpected(*args, **kwargs):
        raise AssertionError("empty scope must not query the index")

    async with mcp_lifespan():
        for method in ("find", "search"):
            monkeypatch.setattr(service.viking_fs, method, unexpected)
            await api("POST", "/search/" + method, json={"query": ""}, status=400)
            await api.tool(method, query="", fail=True)
            assert (await api("POST", "/search/" + method, json={"query": "known"}))["total"] == 0


@pytest.mark.asyncio
async def test_visible_access(mixed):
    api, create = mixed
    await create(
        [
            {"From": HOME},
            {"From": HOME, "To": DOCS, "Access": "rw"},
            {"From": HOME, "To": "viking://copy", "Access": "ro"},
            *EXTERNAL,
        ],
        ["work", "shop"],
    )
    for root, access in [
        (HOME, "manage"),
        (DOCS, "write"),
        ("viking://copy", "read"),
        (SHARED + "/work", "read"),
    ]:
        stat = await api("GET", "/fs/stat", params={"uri": root + FILE})
        assert stat["access"] == access
        for route in ("ls", "tree"):
            entries = await api("GET", "/fs/" + route, params={"uri": root})
            assert next(e for e in entries if e["uri"] == root + FILE)["access"] == access


@pytest.mark.asyncio
async def test_acl_and_peer_limits(users, service, monkeypatch):
    from openviking.server.mcp_endpoint import mcp_lifespan
    from openviking.server.upload_token_store import upload_token_store

    api, create = users
    root = "viking://resources/team"

    service.viking_fs.acl_manager.set_principal_directory(api.manager)
    await service.runtime_config_manager.patch_account("team", {"acl": {"enabled": True}})
    await api("POST", "/fs/mkdir", user="boss", view=False, json={"uri": root})
    await service.resources.wait_processed()
    await api(
        "POST",
        "/content/write",
        user="boss",
        view=False,
        json={"uri": root + FILE, "mode": "create", "content": "shared", "wait": True},
    )
    await create([{"From": root}])
    await api(
        "PUT",
        "/acl",
        user="boss",
        view=False,
        json={
            "uri": root,
            "acl_mode": "restricted",
            "entries": [{"principal": "user:assistant", "level": "read"}],
        },
    )
    await create([{"From": root, "Access": "rw"}], status=403)
    assert await api("GET", "/content/read", params={"uri": root + FILE}) == "shared"
    target = root + "/blocked"
    await api("POST", "/fs/mkdir", json={"uri": target}, status=403)
    await api(
        "POST",
        "/content/batch-write",
        json={"root_uri": root, "operations": [{"uri": root + FILE, "content": "changed"}]},
        status=403,
    )
    async with mcp_lifespan():

        def unexpected(*args, **kwargs):
            raise AssertionError("signed a link for a read-only destination")

        monkeypatch.setattr(upload_token_store, "issue", unexpected)
        await api.tool("add_resource", path="/fixture/file.md", to=target, fail=True)
    await api("GET", "/fs/stat", user="boss", view=False, params={"uri": target}, status=404)
    assert (
        await api("GET", "/content/read", user="boss", view=False, params={"uri": root + FILE})
        == "shared"
    )
    await create([OWN])
    target = "viking://user/assistant/peers/p2/resources/blocked"
    await api("POST", "/fs/mkdir", peer="p1", json={"uri": target}, status=403)
    await api("GET", "/fs/stat", view=False, params={"uri": target}, status=404)


@pytest.mark.asyncio
async def test_different_embedding_model(mixed, service, monkeypatch):
    from dataclasses import replace

    api, create = mixed
    await api.foreign()
    resolver = service.vector_config_resolver
    original = resolver.resolve

    async def different(account):
        settings = await original(account)
        return (
            replace(settings, embedding_profile="unrelated-model")
            if account == "external"
            else settings
        )

    old = await api("GET", "/views/desk", view=False)
    monkeypatch.setattr(resolver, "resolve", different)
    await create([OWN, {"Account": "external", "From": "viking://resources"}], ["foreign"], 400)
    assert await api("GET", "/views/desk", view=False) == old


@pytest.mark.asyncio
async def test_cross_source_user_peer(mixed, service):
    api, create = mixed
    base = "viking://user/work/peers"
    for peer in ("p1", "p2"):
        await api(
            "POST",
            "/content/write",
            user="work",
            view=False,
            peer=peer,
            json={
                "uri": base + "/" + peer + "/resources" + FILE,
                "content": "ViewToken " + peer,
                "mode": "create",
                "wait": True,
            },
        )
    await service.resources.wait_processed()
    await create([{"From": base, "To": DOCS}], ["work"])
    for peer in ("p1", "p2", None):
        for name in ("p1", "p2"):
            status = 200 if peer in (None, name) else 403
            suffix = "/" + name + "/resources" + FILE
            original = await api(
                "GET",
                "/content/read",
                user="work",
                view=False,
                params={"uri": base + suffix},
                peer=peer,
                status=status,
            )
            assert (
                await api(
                    "GET", "/content/read", params={"uri": DOCS + suffix}, peer=peer, status=status
                )
                == original
            )
        for method in ("find", "search"):
            result = await api(
                "POST",
                "/search/" + method,
                json={
                    "query": "ViewToken",
                    "target_uri": DOCS,
                    "level": [2],
                    "score_threshold": -1,
                },
                peer=peer,
            )
            assert {entry["uri"] for entry in result["resources"]} == {
                DOCS + "/" + name + "/resources" + FILE
                for name in ("p1", "p2")
                if peer in (None, name)
            }


@pytest.mark.asyncio
async def test_mcp_media_order(mixed, service, monkeypatch):
    import io
    import wave

    from openviking.server import mcp_endpoint
    from openviking.server.identity import RequestContext, Role
    from openviking_cli.session.user_id import UserIdentifier

    api, create = mixed
    alias = SHARED + "/alias"
    await create([*EXTERNAL, dict(EXTERNAL[0], To=alias)], ["work", "shop"])
    data = io.BytesIO()
    with wave.open(data, "wb") as audio:
        audio.setparams((1, 2, 8000, 0, "NONE", ""))
        audio.writeframes(bytes(32))
    for source_user, mount in zip(("work", "shop"), EXTERNAL, strict=True):
        await service.viking_fs.write_file_bytes(
            mount["From"] + "/a.wav",
            data.getvalue(),
            ctx=RequestContext(UserIdentifier("team", source_user), Role.USER),
        )
    work, shop = [m["To"] for m in EXTERNAL]
    events = []
    fingerprint = api.manager.view_source
    read_bytes = service.fs.read_file_bytes
    read_text = service.fs.read_visible

    async def checked(account, user):
        events.append(user)
        return await fingerprint(account, user)

    async def observed(uri, **kwargs):
        data = await read_bytes(uri, **kwargs)
        events.append(uri)
        return data

    async def revoke(uri, **kwargs):
        result = await read_text(uri, **kwargs)
        await api.manager.regenerate_key("team", "shop")
        events.append("revoked")
        return result

    monkeypatch.setattr(api.manager, "view_source", checked)
    monkeypatch.setattr(service.fs, "read_file_bytes", observed)
    monkeypatch.setattr(mcp_endpoint, "_MCP_MEDIA_MAX_BYTES", len(data.getvalue()))
    async with mcp_endpoint.mcp_lifespan():
        blocks = await api.tool(
            "read", uri=[work + "/a.wav", alias + FILE, shop + FILE, shop + "/a.wav"], blocks=True
        )
        assert blocks[1]["type"] == "audio"
        assert "ViewToken work" in blocks[3]["text"]
        assert "ViewToken shop" in blocks[5]["text"]
        assert "combined media size" in blocks[7]["text"]
        media_events = events.copy()
        partial = await api.tool("read", uris=["invalid-file-name", alias + FILE], raw=True)
        assert "invalid-file-name" in partial and "ViewToken work" in partial
        events.clear()
        monkeypatch.setattr(service.fs, "read_visible", revoke)
        blocks = await api.tool("read", uris=[work + FILE, shop + "/a.wav"], blocks=True)
        assert events == ["work", "revoked", "shop"]
        assert media_events == ["work", work + "/a.wav", "shop"]
        assert len(blocks) == 1 and "expired" in blocks[0]["text"]
        assert "ViewToken work" in blocks[0]["text"]


@pytest.mark.asyncio
async def test_interleaved_traversal(mixed, service, monkeypatch):
    import asyncio

    from openviking.server.identity import RequestContext, Role
    from openviking.service.view.model import RequestView
    from openviking_cli.exceptions import InvalidArgumentError, PermissionDeniedError
    from openviking_cli.session.user_id import UserIdentifier

    api, create = mixed
    await create([dict(EXTERNAL[i % 2], To=SHARED + f"/a{i}") for i in range(6)], ["work", "shop"])
    table = api.state.view_store.select((api.state.view_store.owner("team", "assistant"), "desk"))
    events = []
    active = set()
    fingerprint = api.manager.view_source

    async def checked(account, user):
        assert not active
        events.append(user)
        return await fingerprint(account, user)

    async def run(mode, limit=100):
        events.clear()
        ctx = RequestContext(
            UserIdentifier("team", "assistant"), Role.USER, view=RequestView(table, api.manager)
        )
        calls = 0

        async def grep(scope, *args, **kwargs):
            nonlocal calls
            i = calls
            calls += 1
            assert scope == EXTERNAL[i % 2]["From"]
            events.append(i)
            active.add(i)
            try:
                if mode == "fail" and i == 3:
                    raise PermissionDeniedError("later")
                await asyncio.sleep(0)
                if mode == "fail" and i == 2:
                    raise InvalidArgumentError("first")
                hits = [{"uri": scope + FILE, "line": 1}] if mode == "hit" else []
                return {"matches": hits, "count": len(hits), "files_scanned": 1}
            finally:
                active.remove(i)
                events.append(("done", i))

        monkeypatch.setattr(service.viking_fs, "grep", grep)
        return await service.fs.grep(SHARED, "token", ctx, node_limit=limit)

    monkeypatch.setattr(api.manager, "view_source", checked)
    assert (await run("hit", 1))["count"] == 1
    assert events == ["work", 0, ("done", 0)]
    result = await run("miss")
    assert result["files_scanned"] == 6 and not result["matches"]
    assert events[:6] == ["work", 0, ("done", 0), "shop", 1, ("done", 1)]
    assert events[6:10] == [2, 3, 4, 5]
    with pytest.raises(InvalidArgumentError, match="first"):
        await run("fail")
    assert 3 in events and not active

    # After the first two source users, a page with one remaining slot starts one job.
    result = await run("hit", 3)
    assert [row["uri"] for row in result["matches"]] == [SHARED + f"/a{i}" + FILE for i in range(3)]
    assert result["files_scanned"] == 3 and 3 not in events

    async def check_window(method):
        events.clear()
        gate = asyncio.Event()
        storage_method = "glob" if method == "glob" else "tree"
        native = getattr(service.viking_fs, storage_method)
        calls = 0

        async def observe(*args, **kwargs):
            nonlocal calls
            i = calls
            calls += 1
            active.add(i)
            try:
                if len(active) == 4:
                    gate.set()
                if i >= 2:
                    await asyncio.wait_for(gate.wait(), 5)
                return await native(*args, **kwargs)
            finally:
                active.remove(i)

        with monkeypatch.context() as patch:
            patch.setattr(service.viking_fs, storage_method, observe)
            if method == "glob":
                result = await api(
                    "POST", "/search/glob", json={"uri": SHARED, "pattern": "**/notes.md"}
                )
                paths = result["matches"]
            else:
                rows = await api(
                    "GET",
                    "/fs/" + method,
                    params={"uri": SHARED, "recursive": True, "include_abstract": False},
                )
                paths = [row["uri"] for row in rows if not row["isDir"]]
        assert events == ["work", "shop"] and calls == 6 and gate.is_set()
        assert paths == [SHARED + f"/a{i}" + FILE for i in range(6)]

    for method in ("glob", "tree", "ls"):
        await check_window(method)


@pytest.mark.asyncio
async def test_mcp_view_help():
    from openviking.server.mcp_endpoint import mcp

    tools = {tool.name: tool.description for tool in await mcp.list_tools()}
    for name in ("list", "tree", "find", "search", "grep", "glob"):
        description = " ".join(tools[name].split())
        assert "selected view" in description and "tag filter can widen" in description
        if name in ("grep", "glob"):
            assert "one starting URI" in description


@pytest.mark.asyncio
@pytest.mark.parametrize("selection", ["none", "empty", "native", "mixed"])
async def test_root_spellings(mixed, selection):
    from openviking.server.mcp_endpoint import mcp_lifespan

    api, create = mixed
    selected = selection != "none"
    if selection in {"empty", "native"}:
        await create([] if selection == "empty" else ROOTS)

    async def results(uri):
        async def get(method):
            return await api("GET", "/fs/" + method, view=selected, params={"uri": uri})

        assert (await get("stat"))["uri"] == "viking://"
        paths = {}
        for method in ("ls", "tree"):
            paths[method] = [row["uri"] for row in await get(method)]
        for method, pattern in (("grep", "ViewToken"), ("glob", "**/notes.md")):
            response = await api(
                "POST", "/search/" + method, view=selected, json={"uri": uri, "pattern": pattern}
            )
            paths[method] = [
                hit if isinstance(hit, str) else hit["uri"] for hit in response["matches"]
            ]
        for method in ("find", "search"):
            response = await api(
                "POST",
                "/search/" + method,
                view=selected,
                json={"target_uri": uri, "query": "ViewToken", "level": [2], "score_threshold": -1},
            )
            paths[method] = [hit["uri"] for hit in response["resources"]]
        listing = await api.tool("list", view=selected, uri=uri)
        if selection == "empty":
            # The native message echoes the caller's exact spelling.
            assert listing == f"(no entries under {uri})"
        else:
            paths["mcp"] = listing
        return paths

    async with mcp_lifespan():
        canonical = await results("viking://")
        assert len(canonical["glob"]) == {"empty": 0, "mixed": 3}.get(selection, 1)
        for root in ("viking:///", "viking:////"):
            assert await results(root) == canonical
    await api("GET", "/fs/ls", view=selected, params={"uri": "viking:///user"}, status=400)
    await api("GET", "/fs/ls", view=selected, params={"uri": "viking://temp/"}, status=400)


@pytest.mark.asyncio
async def test_directory_spellings(mixed):
    api, _ = mixed
    for selected, path in [(False, HOME), (True, HOME), (True, SHARED), (True, SHARED + "/work")]:

        async def entries(uri, selected=selected):
            return await api("GET", "/fs/ls", view=selected, params={"uri": uri})

        expected = await entries(path)
        assert expected == await entries(path + "/") == await entries(path + "//")
    for invalid in ("viking:///shared", SHARED + "/../work", SHARED + "//work"):
        await api("GET", "/fs/ls", params={"uri": invalid}, status=400)


@pytest.mark.asyncio
async def test_native_scope_spellings(mixed):
    from openviking.core.uri_validation import validate_request_viking_uri, validate_visible_uri
    from openviking.server.identity import RequestContext, Role
    from openviking.service.view.model import RequestView
    from openviking_cli.session.user_id import UserIdentifier

    api, create = mixed
    await create(ROOTS)
    ctx = RequestContext(UserIdentifier("team", "assistant"), Role.USER)
    table = api.state.view_store.select((api.state.view_store.owner("team", "assistant"), "desk"))
    selected = RequestContext(ctx.user, ctx.role, view=RequestView(table, api.manager))
    for uri in (
        HOME.replace("/resources", "//resources") + FILE,
        "viking://~//resources/personal" + FILE,
        "viking://agent//skills//",
        "viking://resources//docs//",
        "viking://system//compile//",
    ):
        native = validate_request_viking_uri(uri, ctx)
        assert validate_visible_uri(uri, selected) == native
        options = {"params": {"uri": uri}, "status": None}
        expected = await api("GET", "/fs/stat", view=False, **options)
        assert expected[0] in (200, 403, 404)
        assert await api("GET", "/fs/stat", **options) == expected
        if native == HOME + FILE:
            assert await api("GET", "/content/read", params={"uri": uri}) == "ViewToken assistant"


@pytest.mark.asyncio
async def test_mount_boundary_spellings(users, service):
    api, create = users
    await api.foreign()
    root = "viking://resources"
    team = root + "/team"
    folder = team + "/docs"
    marker = "PathProbe892"
    for actor in ("assistant", "foreign"):
        await api(
            "POST",
            "/content/write",
            actor,
            False,
            json={
                "uri": folder + FILE,
                "mode": "create",
                "content": marker + " " + actor,
                "wait": True,
            },
        )
    await service.resources.wait_processed()

    async def check(base, actor, access):
        target = base + FILE
        content = marker + " " + actor
        assert await api("GET", "/content/read", params={"uri": target}) == content
        stat = await api("GET", "/fs/stat", params={"uri": target})
        assert (stat["uri"], stat["access"]) == (target, access)
        for method in ("ls", "tree"):
            rows = await api("GET", "/fs/" + method, params={"uri": base})
            assert [(row["uri"], row["access"]) for row in rows] == [(target, access)]
        glob = await api("POST", "/search/glob", json={"uri": base, "pattern": "**/notes.md"})
        assert glob["matches"] == [target]
        grep = await api("POST", "/search/grep", json={"uri": base, "pattern": marker})
        canonical = folder + FILE
        assert [(m["uri"], m["content"]) for m in grep["matches"]] == [(canonical, content)]
        for method in ("find", "search"):
            hits = await api(
                "POST",
                "/search/" + method,
                json={"target_uri": base, "query": marker, "level": [2], "read_content": True},
            )
            assert [(m["uri"], m["content"]) for m in hits["resources"]] == [(canonical, content)]

    for source, actor, access in [
        (team, "assistant", "manage"),
        (root, "assistant", "read"),
        (root, "foreign", "read"),
        (team, "foreign", "read"),
    ]:
        mount = {"From": source}
        if access == "read":
            mount["Access"] = "ro"
        if actor == "foreign":
            mount["Account"] = "external"
        await create([mount], ["foreign"] if actor == "foreign" else [])
        for path in (folder, root + "//team/docs", team + "//docs"):
            await check(path, actor, access)
        if access == "read":
            await api(
                "POST",
                "/content/write",
                status=403,
                json={"uri": root + "//team/docs" + FILE, "content": "blocked", "mode": "replace"},
            )

    await create([{"From": "viking://agent/skills"}])
    for path in ("viking://agent/skills", "viking://agent//skills"):
        assert await api("GET", "/fs/ls", params={"uri": path}) == await api(
            "GET", "/fs/ls", view=False, params={"uri": path}
        )


@pytest.mark.asyncio
async def test_virtual_parent_spellings(mixed):
    from openviking.server.mcp_endpoint import mcp_lifespan

    api, create = mixed
    parent = "viking://resources/desk"
    alias = parent + "/work"
    spelled = "viking://resources//desk"
    mount = spelled + "//work"
    await create([dict(EXTERNAL[0], To=alias)], ["work"])
    assert (await api("GET", "/fs/stat", params={"uri": spelled}))["isDir"]
    assert (await api("GET", "/fs/stat", params={"uri": mount + FILE}))["uri"] == mount + FILE
    for method in ("ls", "tree"):
        rows = await api("GET", "/fs/" + method, params={"uri": mount})
        assert [(row["uri"], row["access"]) for row in rows] == [(mount + FILE, "read")]
    rows = await api("GET", "/fs/tree", params={"uri": spelled})
    assert [row["rel_path"] for row in rows] == ["work", "work/notes.md"]
    for uri, pattern, expected in [
        (spelled, "work/*.md", alias + FILE),
        (mount, "*.md", mount + FILE),
    ]:
        result = await api("POST", "/search/glob", json={"uri": uri, "pattern": pattern})
        assert result["matches"] == [expected]
    grep = {"uri": spelled, "pattern": "ViewToken"}
    result = await api("POST", "/search/grep", json=grep)
    assert [hit["uri"] for hit in result["matches"]] == [alias + FILE]
    for exclude in (mount, mount + FILE):
        result = await api("POST", "/search/grep", json=dict(grep, exclude_uri=exclude))
        assert not result["matches"]
    for method in ("find", "search"):
        hits = await api(
            "POST",
            "/search/" + method,
            json={
                "target_uri": [spelled, alias, mount],
                "query": "ViewToken",
                "level": [2],
                "score_threshold": -1,
                "read_content": True,
            },
        )
        assert [(m["uri"], m["content"]) for m in hits["resources"]] == [
            (alias + FILE, "ViewToken work")
        ]
    for method in ("grep", "glob"):
        for opts in ({"uri": [alias, mount]}, {"uri": mount, "include_tags": True}):
            await api("POST", "/search/" + method, json={"pattern": "x", **opts}, status=400)
    async with mcp_lifespan():
        assert "notes.md" in await api.tool("list", uri=mount)
        assert "ViewToken work" in await api.tool("read", uris=[mount + FILE, alias + FILE])
    await api("GET", "/content/read", params={"uri": spelled + "/workshop" + FILE}, status=403)


@pytest.mark.asyncio
async def test_virtual_directory_order(mixed):
    api, create = mixed
    await create([{"From": HOME, "To": SHARED + p} for p in ("/z", "/a/inner", "/a-")])
    for pattern in ("*", "*/", "{a,a-,z}"):
        result = await api("POST", "/search/glob", json={"uri": SHARED, "pattern": pattern})
        assert result["matches"] == [SHARED + p for p in ("/a/", "/a-/", "/z/")]
    rows = await api("GET", "/fs/tree", params={"uri": SHARED, "node_limit": 2})
    assert [r["uri"] for r in rows] == [SHARED + "/a", SHARED + "/a/inner"]


@pytest.mark.asyncio
@pytest.mark.parametrize("method", ["find", "search"])
async def test_mapped_item_preflight(mixed, service, monkeypatch, method):
    api, _ = mixed

    async def unexpected(**kwargs):
        pytest.fail("Item query reached storage")

    monkeypatch.setattr(service.viking_fs, method, unexpected)
    await api(
        "POST",
        "/search/" + method,
        json={"query": "ViewToken", "search_as_item": True, "target_uri": SHARED + "/work"},
        status=400,
    )


@pytest.mark.asyncio
async def test_mixed_root_pages(mixed):
    api, create = mixed
    await create([*ROOTS, {"From": HOME, "To": "viking://z"}])
    for order in ({}, {"sort_by": "name"}, {"sort_by": "mtime"}):
        params = dict(uri="viking://", simple=True, recursive=True, sort_order="desc", **order)
        native = await api("GET", "/fs/ls", params=params, view=False)
        whole = await api("GET", "/fs/ls", params=params)
        assert [uri for uri in whole if not uri.startswith("viking://z")] == native
        for offset in range(0, len(whole), 2):
            page = await api("GET", "/fs/ls", params=dict(params, offset=offset, limit=2))
            assert page == whole[offset : offset + 2]


@pytest.mark.asyncio
async def test_negative_listing_windows(mixed):
    api, create = mixed
    await create([*ROOTS, *EXTERNAL], ["work", "shop"])
    for uri in (SHARED, "viking://"):
        for route, options in (("ls", {}), ("ls", {"recursive": True}), ("tree", {})):
            params = dict(uri=uri, simple=True, **options)
            whole = await api("GET", "/fs/" + route, params=params)
            for limit, offset in ((-1, 0), (-2, 1), (-1, len(whole))):
                page = await api(
                    "GET", "/fs/" + route, params=dict(params, node_limit=limit, offset=offset)
                )
                assert page == whole[offset:]

    # An unmounted sibling must not consume a position in the visible window.
    paths = [HOME + "/" + name for name in ("a", "b", "c")]
    for path in paths:
        await api("POST", "/fs/mkdir", view=False, json={"uri": path})
    await create([{"From": path, "Access": "ro"} for path in paths])
    params = {"uri": HOME, "simple": True, "node_limit": -1, "offset": 1}
    assert await api("GET", "/fs/ls", params=params) == paths[1:]


@pytest.mark.asyncio
async def test_archive_scope_on_download(users):
    api, create = users
    uri = "viking://resources/published"
    await api(
        "POST",
        "/content/write",
        view=False,
        json={"uri": uri + FILE, "mode": "create", "content": "sample", "wait": True},
    )
    await create([{"From": uri}])
    archive = await api("POST", "/pack/export", json={"uri": uri, "max_part_size": 65536})
    download = "/pack/download/" + archive["task_id"]
    assert (await api("GET", download))["files"]
    await create([{"From": uri, "To": DOCS}])
    for suffix in ("", "/manifest", "/parts/1"):
        await api("GET", download + suffix, status=403)

    await api.foreign()
    await create(ROOTS, user="foreign")
    backup = {"max_part_size": 65536}
    archive = await api("POST", "/pack/backup", "foreign", view=False, json=backup)
    download = "/pack/download/" + archive["task_id"]
    assert (await api("GET", download, "foreign", view=False))["files"]
    await api("POST", "/pack/backup", "foreign", json=backup, status=403)
    await api("POST", "/pack/restore", "foreign", json={"temp_file_id": "unused"}, status=403)
    for suffix in ("", "/manifest", "/parts/1"):
        await api("GET", download + suffix, "foreign", status=403)


@pytest.mark.asyncio
async def test_record_id_responses(mixed):
    import signal

    from openviking.storage.vector_ids import vector_record_id

    api, create = mixed
    uri = HOME + FILE
    record = vector_record_id("team", uri, level=2)

    def expired(*_):
        pytest.fail("Record ID lookup blocked the server event loop")

    # An asyncio timeout cannot interrupt a synchronous ancestor walk.
    if hasattr(signal, "SIGALRM"):
        previous = signal.signal(signal.SIGALRM, expired)
        signal.alarm(15)
    try:
        for mounts, selected, expected in (
            (ROOTS, False, 200),
            (ROOTS, True, 200),
            ([{"From": HOME, "To": DOCS, "Access": "ro"}], True, 403),
        ):
            await create(mounts)
            for endpoint in ("/fs/stat", "/content/read"):
                for value, status in ((record, expected), ("0" * 32, 404)):
                    await api("GET", endpoint, view=selected, params={"uri": value}, status=status)
                    assert await api("GET", "/content/read", view=False, params={"uri": uri}) == (
                        "ViewToken assistant"
                    )
    finally:
        if hasattr(signal, "SIGALRM"):
            signal.alarm(0)
            signal.signal(signal.SIGALRM, previous)


@pytest.mark.asyncio
async def test_retrieval_batch_source_user_reads_and_freshness(users, service, monkeypatch):
    api, _ = users
    source_users = [f"source{i}" for i in range(10)]
    source_user_keys = {}
    for name in source_users:
        created = await api(
            "POST",
            "/admin/accounts/team/users",
            user="boss",
            view=False,
            json={"user_id": name},
        )
        source_user_keys[name] = created["user_key"]
        doc = f"viking://user/{name}/resources/docs/notes.md"
        reply = await api.client.post(
            BASE + "/content/write",
            headers={"X-API-Key": source_user_keys[name]},
            json={"uri": doc, "content": f"BatchToken {name}", "mode": "create", "wait": True},
        )
        assert reply.status_code == 200, reply.text
    await service.resources.wait_processed()

    mounts = [
        {
            "From": f"viking://user/{name}/resources/docs",
            "To": f"viking://shared/o{i}",
            "Access": "ro",
        }
        for i, name in enumerate(source_users)
    ]
    await api(
        "POST",
        "/views",
        view=False,
        json={
            "view": {"Name": "desk", "Mounts": mounts},
            "source_keys": [source_user_keys[name] for name in source_users],
        },
    )

    store = api.manager._store
    calls = {"single": 0, "batch": 0}
    orig_single = store.view_source
    orig_batch = store.view_sources

    async def count_single(*args, **kwargs):
        calls["single"] += 1
        return await orig_single(*args, **kwargs)

    async def count_batch(*args, **kwargs):
        calls["batch"] += 1
        return await orig_batch(*args, **kwargs)

    monkeypatch.setattr(store, "view_source", count_single)
    monkeypatch.setattr(store, "view_sources", count_batch)

    for endpoint in ("/search/find", "/search/search"):
        calls["single"] = calls["batch"] = 0
        res = await api(
            "POST",
            endpoint,
            json={
                "query": "BatchToken",
                "target_uri": SHARED,
                "limit": 50,
                "include_provenance": True,
            },
        )
        uris = {
            item["uri"] for item in res.get("resources", []) if item["uri"].endswith("/notes.md")
        }
        assert uris == {f"viking://shared/o{i}/notes.md" for i in range(10)}
        assert calls["batch"] == 1
        assert calls["single"] == 0
        if endpoint == "/search/search":
            assert res["provenance"][0]["searched_directories"] == [
                f"viking://shared/o{i}" for i in range(10)
            ]

    # Next request must re-read live credentials rather than reusing a prior snapshot.
    await api.manager.regenerate_key("team", "source9")
    await api(
        "POST",
        "/search/find",
        json={"query": "BatchToken", "target_uri": SHARED, "limit": 20},
        status=403,
    )


@pytest.mark.asyncio
async def test_retrieval_batch_preserves_error_order(mixed, service, monkeypatch):
    from openviking_cli.exceptions import InvalidArgumentError

    api, create = mixed
    # Descendants under SHARED are ordered alphabetically: shop precedes work.
    await create(EXTERNAL, ["work", "shop"])
    await api.manager.regenerate_key("team", "work")

    fs = service.search._ensure_initialized()
    orig_ensure = fs._ensure_retrieval_scope

    async def fail_shop(dirs, ctx):
        if ctx.user.user_id == "shop":
            raise InvalidArgumentError("earlier-reader-error")
        return await orig_ensure(dirs, ctx)

    monkeypatch.setattr(fs, "_ensure_retrieval_scope", fail_shop)
    status, _, code = await api(
        "POST",
        "/search/find",
        json={"query": "ViewToken", "target_uri": SHARED, "limit": 10},
        status=None,
    )
    assert status == 400
    assert code == "INVALID_ARGUMENT"

    monkeypatch.setattr(fs, "_ensure_retrieval_scope", orig_ensure)
    await api(
        "POST",
        "/search/find",
        json={"query": "ViewToken", "target_uri": SHARED, "limit": 10},
        status=403,
    )


@pytest.mark.asyncio
async def test_retrieval_searched_directories_aliases_and_actor_peer(mixed, service):
    api, create = mixed
    peer_mem = "viking://user/assistant/peers/peer-a/memories/note.md"
    await api(
        "POST",
        "/content/write",
        view=False,
        json={"uri": peer_mem, "content": "PeerAliasToken", "mode": "create", "wait": True},
    )
    await service.resources.wait_processed()

    await create(
        [
            {"From": HOME, "To": SHARED + "/a1", "Access": "ro"},
            {"From": HOME, "To": SHARED + "/a2", "Access": "ro"},
            {"From": "viking://user/assistant", "To": SHARED + "/u-root", "Access": "ro"},
        ]
    )
    res = await api(
        "POST",
        "/search/search",
        peer="peer-a",
        json={
            "query": "PeerAliasToken",
            "target_uri": SHARED,
            "limit": 10,
            "include_provenance": True,
        },
    )
    assert res.get("provenance")
    dirs = res["provenance"][0]["searched_directories"]
    assert len(dirs) == len(dict.fromkeys(dirs))
    assert SHARED + "/a1" in dirs
    assert SHARED + "/a2" in dirs
    assert any(d.startswith(SHARED + "/u-root/peers/peer-a") for d in dirs)
    assert dirs.index(SHARED + "/a1") < dirs.index(SHARED + "/a2")


@pytest.mark.asyncio
async def test_concurrent_find_reads_each_source_user_once_and_keeps_snapshot(
    mixed, service, monkeypatch
):
    """SNAP-01: concurrent find sharing ctx reads each source user once and keeps snapshot."""
    import asyncio

    from sqlalchemy.ext.asyncio import AsyncSession

    from openviking.server.identity import RequestContext, Role
    from openviking.service.view.model import RequestView
    from openviking_cli.session.user_id import UserIdentifier

    api, create = mixed
    mounts = [
        {"From": EXTERNAL[0]["From"], "To": SHARED + "/one/work", "Access": "ro"},
        {"From": EXTERNAL[0]["From"], "To": SHARED + "/two/work", "Access": "ro"},
        {"From": EXTERNAL[1]["From"], "To": SHARED + "/two/shop", "Access": "ro"},
    ]
    await create(mounts, ["work", "shop"])

    work_reads = 0
    orig_exec = AsyncSession.execute

    async def rotate_after_first_work_read(self, stmt, *args, **kwargs):
        nonlocal work_reads
        sql = " ".join(str(stmt).lower().split())
        params = args[0] if args and isinstance(args[0], dict) else {}
        if (
            sql.startswith("with req(") or sql.startswith("select u.role, c.credential_id")
        ) and "work" in params.values():
            work_reads += 1
            res = await orig_exec(self, stmt, *args, **kwargs)
            if work_reads == 1:
                await api.manager.regenerate_key("team", "work")
                await asyncio.sleep(0.01)
            return res
        return await orig_exec(self, stmt, *args, **kwargs)

    table = api.state.view_store.select((api.state.view_store.owner("team", "assistant"), "desk"))
    shared_ctx = RequestContext(
        UserIdentifier("team", "assistant"),
        Role.USER,
        view=RequestView(table, api.manager),
    )
    with monkeypatch.context() as mp:
        mp.setattr(AsyncSession, "execute", rotate_after_first_work_read)
        await asyncio.gather(
            service.search.find(query="ViewToken", ctx=shared_ctx, target_uri=SHARED + "/one"),
            service.search.find(query="ViewToken", ctx=shared_ctx, target_uri=SHARED + "/two"),
        )
    assert work_reads == 1
    # Next request must re-read live credentials and reject the rotated source user.
    await api(
        "POST",
        "/search/find",
        json={"query": "ViewToken", "target_uri": SHARED + "/two", "limit": 5},
        status=403,
    )


@pytest.mark.asyncio
async def test_batch_storage_error_preserves_reader_error_order(mixed, service, monkeypatch):
    """ORDER-01: batch SQLite failure yields to earlier business error, surfaces when first."""
    from sqlalchemy.exc import OperationalError

    api, create = mixed
    own = "viking://user/assistant/peers/p2/resources/project"
    await api(
        "POST",
        "/content/write",
        view=False,
        peer="p2",
        json={"uri": own + FILE, "content": "OrderToken", "mode": "create", "wait": True},
    )
    await service.resources.wait_processed()
    mounts = [
        {"From": own, "To": SHARED + "/a", "Access": "ro"},
        {"From": EXTERNAL[0]["From"], "To": SHARED + "/work", "Access": "ro"},
        {"From": EXTERNAL[1]["From"], "To": SHARED + "/shop", "Access": "ro"},
    ]
    await create(mounts, ["work", "shop"])

    store = api.manager._store
    orig_single = store.view_source

    async def fail_batch(source_users):
        if ("team", "shop") in source_users:
            raise OperationalError("SELECT 1", {}, Exception("simulated sqlite interrupt"))
        return {}

    async def fail_single(account_id, user_id):
        if (account_id, user_id) == ("team", "shop"):
            raise OperationalError("SELECT 1", {}, Exception("simulated sqlite interrupt"))
        return await orig_single(account_id, user_id)

    monkeypatch.setattr(api.client._transport, "raise_app_exceptions", False)
    with monkeypatch.context() as mp:
        mp.setattr(store, "view_sources", fail_batch)
        mp.setattr(store, "view_source", fail_single)
        # Own peer mismatch (403) comes first -> must not be masked by batch 500.
        st_fwd, _, _ = await api(
            "POST",
            "/search/find",
            peer="p1",
            json={
                "query": "OrderToken",
                "target_uri": [m["To"] for m in mounts],
                "limit": 5,
            },
            status=None,
        )
        assert st_fwd == 403
        # Reversed order: failing external source comes first -> storage error (500) surfaces.
        st_rev, _, _ = await api(
            "POST",
            "/search/find",
            peer="p1",
            json={
                "query": "OrderToken",
                "target_uri": [m["To"] for m in reversed(mounts)],
                "limit": 5,
            },
            status=None,
        )
        assert st_rev == 500

    # Normal revocation control (without storage error): peer 403 still wins when own is first,
    # and revocation 403 wins when revoked source is first.
    await api.manager.regenerate_key("team", "shop")
    for targets in ([m["To"] for m in mounts], [m["To"] for m in reversed(mounts)]):
        await api(
            "POST",
            "/search/find",
            peer="p1",
            json={"query": "OrderToken", "target_uri": targets, "limit": 5},
            status=403,
        )


@pytest.mark.asyncio
async def test_cross_chunk_batch_error_preserves_first_chunk_error(users, service, monkeypatch):
    """ORDER-01 cross-chunk: chunk-2 failure (>400 source users) must not mask chunk-1 403."""
    from sqlalchemy.exc import OperationalError

    from openviking.server.identity import RequestContext, Role
    from openviking_cli.session.user_id import UserIdentifier

    api, _ = users
    source_keys, mounts = [], []
    for i in range(401):
        uid = f"p{i:03d}"
        source_keys.append(await api.manager.register_user("team", uid))
        prefix = "peers/p2/" if i == 0 else ""
        src = f"viking://user/{uid}/{prefix}resources/shared"
        await service.viking_fs.mkdir(
            src, ctx=RequestContext(UserIdentifier("team", uid), Role.USER), exist_ok=True
        )
        mounts.append({"From": src, "To": f"{SHARED}/d{i:03d}", "Access": "ro"})
    await api(
        "POST",
        "/views",
        view=False,
        json={"view": {"Name": "desk", "Mounts": mounts}, "source_keys": source_keys},
    )
    await service.resources.wait_processed()

    store = api.manager._store
    orig_batch = store.view_sources
    orig_single = store.view_source

    async def fail_tail_batch(source_users):
        if ("team", "p400") in source_users:
            raise OperationalError("SELECT 1", {}, Exception("chunk-2 sqlite interrupt"))
        return await orig_batch(source_users)

    async def fail_tail_single(account_id, user_id):
        if (account_id, user_id) == ("team", "p400"):
            raise OperationalError("SELECT 1", {}, Exception("tail sqlite interrupt"))
        return await orig_single(account_id, user_id)

    monkeypatch.setattr(api.client._transport, "raise_app_exceptions", False)
    with monkeypatch.context() as mp:
        mp.setattr(store, "view_sources", fail_tail_batch)
        mp.setattr(store, "view_source", fail_tail_single)
        st_fwd, _, err_fwd = await api(
            "POST",
            "/search/find",
            peer="p1",
            json={"query": "anything", "target_uri": SHARED, "limit": 5},
            status=None,
        )
        assert st_fwd == 403
        assert err_fwd == "PERMISSION_DENIED"

        st_rev, _, err_rev = await api(
            "POST",
            "/search/find",
            peer="p1",
            json={
                "query": "anything",
                "target_uri": [mounts[-1]["To"], mounts[0]["To"]],
                "limit": 5,
            },
            status=None,
        )
        assert st_rev == 500
        assert err_rev == "INTERNAL"


@pytest.mark.asyncio
async def test_cancelled_first_reader_does_not_cancel_waiting_caller(mixed, service, monkeypatch):
    """CANCEL-02: cancelling the first source-user reader lets an uncancelled waiter retry."""
    import asyncio

    from openviking.server.identity import RequestContext, Role
    from openviking.service.view.model import RequestView
    from openviking_cli.session.user_id import UserIdentifier

    api, create = mixed
    mounts = [
        {"From": EXTERNAL[0]["From"], "To": SHARED + "/work", "Access": "ro"},
    ]
    await create(mounts, ["work"])

    table = api.state.view_store.select((api.state.view_store.owner("team", "assistant"), "desk"))
    shared_ctx = RequestContext(
        UserIdentifier("team", "assistant"),
        Role.USER,
        view=RequestView(table, api.manager),
    )

    store = api.manager._store
    orig_single = store.view_source
    entered = asyncio.Event()
    calls = 0

    async def slow_first_read(account_id, user_id):
        nonlocal calls
        calls += 1
        if calls == 1:
            entered.set()
            await asyncio.sleep(10)
        return await orig_single(account_id, user_id)

    with monkeypatch.context() as mp:
        mp.setattr(store, "view_source", slow_first_read)
        t1 = asyncio.create_task(
            service.search.find(query="ViewToken", ctx=shared_ctx, target_uri=SHARED + "/work")
        )
        await entered.wait()
        t2 = asyncio.create_task(
            service.search.find(query="ViewToken", ctx=shared_ctx, target_uri=SHARED + "/work")
        )
        await asyncio.sleep(0)
        t1.cancel()
        with pytest.raises(asyncio.CancelledError):
            await t1
        res = await t2
        assert res is not None
        assert calls == 2


@pytest.mark.asyncio
async def test_transient_source_user_read_error_allows_retry_in_same_request(
    mixed, service, monkeypatch
):
    """RETRY-02: a transient source-user read error is not pinned; subsequent calls retry."""
    from sqlalchemy.exc import OperationalError

    from openviking.server.identity import RequestContext, Role
    from openviking.service.view.model import RequestView
    from openviking_cli.session.user_id import UserIdentifier

    api, create = mixed
    mounts = [
        {"From": EXTERNAL[0]["From"], "To": SHARED + "/work1", "Access": "ro"},
        {"From": EXTERNAL[0]["From"], "To": SHARED + "/work2", "Access": "ro"},
    ]
    await create(mounts, ["work"])

    table = api.state.view_store.select((api.state.view_store.owner("team", "assistant"), "desk"))
    shared_ctx = RequestContext(
        UserIdentifier("team", "assistant"),
        Role.USER,
        view=RequestView(table, api.manager),
    )

    store = api.manager._store
    orig_single = store.view_source
    attempts = 0

    async def fail_once(account_id, user_id):
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise OperationalError("SELECT 1", {}, Exception("transient sqlite interrupt"))
        return await orig_single(account_id, user_id)

    with monkeypatch.context() as mp:
        mp.setattr(store, "view_source", fail_once)
        # First call fails, second call on same ctx retries and succeeds.
        with pytest.raises(OperationalError):
            await service.search.find(
                query="ViewToken", ctx=shared_ctx, target_uri=SHARED + "/work1"
            )
        res = await service.search.find(
            query="ViewToken", ctx=shared_ctx, target_uri=SHARED + "/work2"
        )
        assert res is not None
        assert attempts == 2


@pytest.mark.asyncio
async def test_vlm_plan_cache_reuses_same_config_and_replans_on_model_change(monkeypatch):
    """VLM slim: same-config reload reuses plan; model/temperature/api_base/new request re-plan."""
    import json
    from types import SimpleNamespace as NS

    from openviking.config.vlm import AccountVLMProvider
    from openviking.retrieve.intent_analyzer import IntentAnalyzer
    from openviking_cli.utils.config.vlm_config import VLMConfig

    class FakeManager:
        def __init__(self):
            self.calls: list[str] = []
            self.consumers: dict[str, object] = {}
            self.config = VLMConfig(
                model="planner-a",
                provider="openai",
                api_key="unused",
                api_base="http://127.0.0.1:1",
            )

        def add_update_consumer(self, scope, sections, consumer):
            self.consumers[scope.name] = consumer

        async def resolve_account(self, account_id, fn):
            return fn(
                NS(
                    account=NS(query_planner=None, vlm=None),
                    cluster=NS(query_planner=None, vlm=self.config),
                )
            )

    mgr = FakeManager()
    fail_once = [False]

    async def fake_completion(self, prompt):
        mgr.calls.append(self.model)
        if fail_once[0]:
            fail_once[0] = False
            raise RuntimeError("transient vlm error")
        return json.dumps({"queries": [{"query": f"plan{len(mgr.calls)}"}]})

    monkeypatch.setattr(VLMConfig, "get_completion_async", fake_completion)
    provider = AccountVLMProvider(mgr)
    try:
        cache: dict = {}
        # 1) Initial call -> plan1; 2) Same handle -> reused; 3) Same-config reload -> reused.
        h1 = await provider.get_query_planner("acct1")
        q1 = await IntentAnalyzer(query_planner=h1, plans=cache).analyze(
            "prev", [], current_message="notes"
        )
        q2 = await IntentAnalyzer(query_planner=h1, plans=cache).analyze(
            "prev", [], current_message="notes"
        )
        await mgr.consumers["ACCOUNT"](NS(scope=NS(key="acct1")))
        h2 = await provider.get_query_planner("acct1")
        q3 = await IntentAnalyzer(query_planner=h2, plans=cache).analyze(
            "prev", [], current_message="notes"
        )
        assert [q1.queries[0].query, q2.queries[0].query, q3.queries[0].query] == [
            "plan1",
            "plan1",
            "plan1",
        ]

        # 4) Change model / temperature / api_base -> each re-plans.
        for updates, expected in (
            ({"model": "planner-b"}, "plan2"),
            ({"temperature": 0.75}, "plan3"),
            ({"api_base": "http://127.0.0.1:2"}, "plan4"),
        ):
            mgr.config = mgr.config.model_copy(update=updates)
            await mgr.consumers["ACCOUNT"](NS(scope=NS(key="acct1")))
            h = await provider.get_query_planner("acct1")
            q = await IntentAnalyzer(query_planner=h, plans=cache).analyze(
                "prev", [], current_message="notes"
            )
            assert q.queries[0].query == expected

        # 5) Different prompt in same request -> re-plans; new request -> re-plans.
        h_cur = await provider.get_query_planner("acct1")
        q_diff = await IntentAnalyzer(query_planner=h_cur, plans=cache).analyze(
            "prev", [], current_message="other"
        )
        assert q_diff.queries[0].query == "plan5"
        q_new = await IntentAnalyzer(query_planner=h_cur, plans={}).analyze(
            "prev", [], current_message="notes"
        )
        assert q_new.queries[0].query == "plan6"

        # 6) Failure in one request does not poison the next request (SP2).
        fail_once[0] = True
        with pytest.raises(RuntimeError):
            await IntentAnalyzer(query_planner=h_cur, plans={}).analyze(
                "prev", [], current_message="notes"
            )
        q_after = await IntentAnalyzer(query_planner=h_cur, plans={}).analyze(
            "prev", [], current_message="notes"
        )
        assert q_after.queries[0].query == "plan8"
    finally:
        await provider.close()


@pytest.mark.asyncio
async def test_snapshot_gitignore_restricted_to_native_while_commit_applies_rules(users, service):
    """Snapshot .ovgitignore GET/PUT/DELETE require native admin; 4-root commit still applies rules."""
    api, create = users
    await create(ROOTS, user="boss")

    # Native admin: GET/PUT/DELETE all 200.
    await api("GET", "/snapshot/ignore", user="boss", view=False, status=200)
    await api(
        "PUT",
        "/snapshot/ignore",
        user="boss",
        view=False,
        json={"content": "*.txt\n"},
        status=200,
    )
    await api("DELETE", "/snapshot/ignore", user="boss", view=False, status=200)

    # Set ignore rule natively, then verify 4-root View admin gets 403 on GET/PUT/DELETE.
    await api(
        "PUT",
        "/snapshot/ignore",
        user="boss",
        view=False,
        json={"content": "*.txt\n"},
        status=200,
    )
    await api("GET", "/snapshot/ignore", user="boss", view=True, status=403)
    await api(
        "PUT",
        "/snapshot/ignore",
        user="boss",
        view=True,
        json={"content": "*.log\n"},
        status=403,
    )
    await api("DELETE", "/snapshot/ignore", user="boss", view=True, status=403)

    # 4-root View commit still applies the account .ovgitignore rules.
    for name in ("ignored.txt", "kept.md"):
        await api(
            "POST",
            "/content/write",
            user="boss",
            view=False,
            json={
                "uri": f"viking://resources/snap-ignore/{name}",
                "mode": "create",
                "content": "fixture",
                "wait": True,
            },
        )
    info = await api(
        "POST",
        "/snapshot/commit",
        user="boss",
        view=True,
        json={"paths": ["viking://resources/snap-ignore"], "message": "ignore check"},
        status=200,
    )
    assert info["changed"] == 1
    assert info["ignored"] == 1


@pytest.mark.asyncio
async def test_compile_and_ingest_share_tilde_target_resolution_in_view(
    users, service, monkeypatch
):
    """Compile and ordinary ingest both expand ~ before View mount check; invalid batch stays 403."""
    import asyncio

    from openviking.service.rule.service import RuleService

    async def fake_vlm(*_a, **_kw):
        class Planner:
            model = "synthetic"

            async def get_completion_async(self, *_a, **_kw):
                return '{"mutations":[],"reason":"No new rule needed."}'

        return Planner()

    monkeypatch.setattr(RuleService, "_compiler_vlm", fake_vlm)
    api, create = users
    await create(ROOTS)

    # 1) Ordinary ingest with ~ in 4-root View -> 200 and written.
    up1 = await api(
        "POST",
        "/resources/temp_upload",
        view=True,
        files={"file": ("a.md", b"ingest doc")},
    )
    dst_ingest = "viking://~/resources/tilde-ingest"
    await api(
        "POST",
        "/resources",
        view=True,
        json={"temp_file_id": up1["temp_file_id"], "to": dst_ingest, "wait": True},
        status=200,
    )
    await api("GET", "/fs/stat", view=False, params={"uri": dst_ingest}, status=200)

    # 2) Rule Compile with ~ in 4-root View -> 202, completes, and written.
    up2 = await api(
        "POST",
        "/resources/temp_upload",
        view=True,
        files={"file": ("b.md", b"compile doc")},
    )
    dst_compile = "viking://~/resources/tilde-compile"
    resp = await api(
        "POST",
        "/compile",
        view=True,
        json={
            "to": "viking://~/memories/rules",
            "instruction": "Remember notes.",
            "from": [{"temp_file_id": up2["temp_file_id"], "to": dst_compile}],
        },
        status=202,
    )
    tid = resp["task_id"]
    final = None
    for _ in range(200):
        task = await api("GET", f"/tasks/{tid}", view=False, status=200)
        final = task["status"]
        if final in ("completed", "failed", "cancelled"):
            break
        await asyncio.sleep(0.05)
    assert final == "completed"
    await api("GET", "/fs/stat", view=False, params={"uri": dst_compile}, status=200)

    # 3) Second input missing temp_file_id -> 403 and first target not written.
    up3 = await api(
        "POST",
        "/resources/temp_upload",
        view=True,
        files={"file": ("c.md", b"batch doc")},
    )
    dst_batch = "viking://~/resources/tilde-batch-aborted"
    await api(
        "POST",
        "/compile",
        view=True,
        json={
            "to": "viking://~/memories/rules",
            "instruction": "Remember notes.",
            "from": [
                {"temp_file_id": up3["temp_file_id"], "to": dst_batch},
                {"temp_file_id": "missing-temp-file.md", "to": "viking://~/resources/missing"},
            ],
        },
        status=403,
    )
    await api("GET", "/fs/stat", view=False, params={"uri": dst_batch}, status=404)


@pytest.mark.asyncio
async def test_mcp_tool_scope_personal_shared_and_same_name(users, service, monkeypatch):
    """Q22: MCP discovery, explicit/short invoke, and Live Context share native server-dir scope."""
    from contextlib import asynccontextmanager
    from types import SimpleNamespace
    from unittest.mock import AsyncMock

    from mcp.types import CallToolResult, Tool, ToolAnnotations

    api, create = users
    ro_tool = Tool(
        name="current",
        description="Current weather",
        input_schema={"type": "object", "properties": {}},
        annotations=ToolAnnotations(read_only_hint=True),
    )
    monkeypatch.setattr(
        service.mcps,
        "_discover",
        AsyncMock(return_value=("2025-03-26", None, [ro_tool])),
    )

    calls: list[str] = []

    @asynccontextmanager
    async def fake_session(connection, *_a, **_kw):
        url = connection["url"]

        async def call_tool(_name, **_kwargs):
            calls.append(url)
            return CallToolResult(content=[], structured_content={"source": url})

        yield SimpleNamespace(call_tool=call_tool)

    monkeypatch.setattr(service.mcps, "_session", fake_session)

    user_root = "viking://user/assistant/tools"
    agent_root = "viking://agent/tools"
    # Register personal servers (weather, billing, dup) and shared servers (shared_wx, dup).
    await api(
        "POST",
        "/mcps",
        view=False,
        json={"name": "weather", "url": "https://user-weather.example", "wait": True},
    )
    await api(
        "POST",
        "/mcps",
        view=False,
        json={"name": "billing", "url": "https://user-billing.example", "wait": True},
    )
    await api(
        "POST",
        "/mcps",
        view=False,
        json={"name": "dup", "url": "https://user-dup.example", "wait": True},
    )
    await api(
        "POST",
        "/mcps",
        user="boss",
        view=False,
        json={
            "name": "shared_wx",
            "url": "https://agent-weather.example",
            "target_uri": agent_root,
            "wait": True,
        },
    )
    await api(
        "POST",
        "/mcps",
        user="boss",
        view=False,
        json={
            "name": "dup",
            "url": "https://agent-dup.example",
            "target_uri": agent_root,
            "wait": True,
        },
    )

    user_wx_uri = f"{user_root}/weather/current.json"
    user_bill_uri = f"{user_root}/billing/current.json"
    user_dup_uri = f"{user_root}/dup/current.json"
    agent_wx_uri = f"{agent_root}/shared_wx/current.json"
    agent_dup_uri = f"{agent_root}/dup/current.json"

    live_user_wx = "viking://resources/live/user_wx.md"
    live_user_dup = "viking://resources/live/user_dup.md"
    live_agent_wx = "viking://resources/live/agent_wx.md"
    live_agent_dup = "viking://resources/live/agent_dup.md"

    for tool_uri, node_uri in (
        (user_wx_uri, live_user_wx),
        (user_dup_uri, live_user_dup),
        (agent_wx_uri, live_agent_wx),
        (agent_dup_uri, live_agent_dup),
    ):
        await api(
            "POST",
            "/mcps/mount",
            view=False,
            json={"tool_uri": tool_uri, "node_uri": node_uri, "title": "Live", "wait": True},
        )

    data = {"From": "viking://resources"}

    # 1) Personal server only: mount only weather/ -> weather works, billing & management denied.
    await create([data, {"From": f"{user_root}/weather"}])
    listed = await api("GET", "/mcps", status=200)
    assert [s["name"] for s in listed["servers"]] == ["weather"]
    scoped = await api("GET", "/mcps", params={"target_uri": user_root}, status=200)
    assert [s["name"] for s in scoped["servers"]] == ["weather"]
    found = await api("POST", "/mcps/find", json={"query": "weather"}, status=200)
    assert [t["uri"] for t in found["tools"]] == [user_wx_uri]

    calls.clear()
    await api("POST", "/mcps/invoke", json={"uri": user_wx_uri}, status=200)
    await api("POST", "/mcps/invoke", json={"uri": "weather/current.json"}, status=200)
    live_res = await api("GET", "/content/read", params={"uri": live_user_wx}, status=200)
    assert "Live Result" in live_res
    assert calls == [
        "https://user-weather.example",
        "https://user-weather.example",
        "https://user-weather.example",
    ]

    # Denied sibling server (billing) and management ops must not trigger upstream calls.
    calls.clear()
    await api("POST", "/mcps/invoke", json={"uri": user_bill_uri}, status=403)
    await api("POST", "/mcps/invoke", json={"uri": "billing/current.json"}, status=403)
    await api("DELETE", "/mcps/weather", status=403)
    assert calls == []

    # 2) Shared server only: mount only agent/tools/shared_wx -> works; unmounted personal denied.
    await create([data, {"From": f"{agent_root}/shared_wx"}])
    listed = await api("GET", "/mcps", status=200)
    assert [s["name"] for s in listed["servers"]] == ["shared_wx"]
    calls.clear()
    await api("POST", "/mcps/invoke", json={"uri": agent_wx_uri}, status=200)
    await api("POST", "/mcps/invoke", json={"uri": "shared_wx/current.json"}, status=200)
    live_res = await api("GET", "/content/read", params={"uri": live_agent_wx}, status=200)
    assert "Live Result" in live_res
    assert calls == [
        "https://agent-weather.example",
        "https://agent-weather.example",
        "https://agent-weather.example",
    ]
    calls.clear()
    await api("GET", "/content/read", params={"uri": live_user_wx}, status=403)
    assert calls == []

    # 3) Same-name servers (personal dup + shared dup):
    # 3a) Both mounted -> short name prefers personal.
    await create([data, {"From": f"{user_root}/dup"}, {"From": f"{agent_root}/dup"}])
    calls.clear()
    await api("POST", "/mcps/invoke", json={"uri": "dup/current.json"}, status=200)
    assert calls == ["https://user-dup.example"]

    # 3b) Only shared dup mounted -> short name & live resolve shared; personal dup is 403 (0 calls).
    await create([data, {"From": f"{agent_root}/dup"}])
    listed = await api("GET", "/mcps", status=200)
    assert [(s["root_uri"], s["name"]) for s in listed["servers"]] == [(agent_root, "dup")]
    calls.clear()
    await api("POST", "/mcps/invoke", json={"uri": "dup/current.json"}, status=200)
    live_res = await api("GET", "/content/read", params={"uri": live_agent_dup}, status=200)
    assert "Live Result" in live_res
    assert calls == ["https://agent-dup.example", "https://agent-dup.example"]
    calls.clear()
    await api("POST", "/mcps/invoke", json={"uri": user_dup_uri}, status=403)
    await api("GET", "/content/read", params={"uri": live_user_dup}, status=403)
    assert calls == []

    # 4) No tools mounted -> default list/find empty, invoke/named/live 403 (0 calls), raw=True 200.
    await create([data])
    assert (await api("GET", "/mcps", status=200))["total"] == 0
    assert (await api("POST", "/mcps/find", json={"query": "weather"}, status=200))["total"] == 0
    calls.clear()
    await api("GET", "/mcps", params={"target_uri": user_root}, status=403)
    await api("POST", "/mcps/invoke", json={"uri": user_wx_uri}, status=403)
    await api("POST", "/mcps/invoke", json={"uri": "weather/current.json"}, status=403)
    await api("GET", "/content/read", params={"uri": live_user_wx}, status=403)
    raw_res = await api(
        "GET", "/content/read", params={"uri": live_user_wx, "raw": True}, status=200
    )
    assert "Live Result" not in raw_res
    assert calls == []


@pytest.mark.asyncio
async def test_mcp_find_mixed_ro_and_broken_external_mounts(mixed, service, monkeypatch):
    """MCP-FIND-SCOPE: limit=1 keeps native server over ro sibling; broken external mount ignored."""
    from unittest.mock import AsyncMock

    from mcp.types import Tool, ToolAnnotations

    api, create = mixed
    ro_tool = Tool(
        name="current",
        description="Current weather",
        input_schema={"type": "object", "properties": {}},
        annotations=ToolAnnotations(read_only_hint=True),
    )
    monkeypatch.setattr(
        service.mcps,
        "_discover",
        AsyncMock(return_value=("2025-03-26", None, [ro_tool])),
    )

    user_root = "viking://user/assistant/tools"
    for name in ("aaa", "zzz"):
        await api(
            "POST",
            "/mcps",
            view=False,
            json={"name": name, "url": f"https://{name}.example", "wait": True},
        )
    await service.resources.wait_processed()

    # 1) Mixed native + ro server under the same root: limit=1 must return the native server.
    for keep, hide in (("zzz", "aaa"), ("aaa", "zzz")):
        await create(
            [{"From": f"{user_root}/{keep}"}, {"From": f"{user_root}/{hide}", "Access": "ro"}]
        )
        listed = await api("GET", "/mcps", status=200)
        assert [s["name"] for s in listed["servers"]] == [keep]
        for body in (
            {"query": "weather", "limit": 1},
            {"query": "weather", "limit": 1, "target_uri": user_root},
        ):
            found = await api("POST", "/mcps/find", json=body, status=200)
            assert [t["uri"] for t in found["tools"]] == [f"{user_root}/{keep}/current.json"]

    # 2) Unrelated external mount under tools root whose credentials expire must not break find.
    await create(
        [
            {"From": f"{user_root}/zzz"},
            {"From": EXTERNAL[0]["From"], "To": f"{user_root}/ext_work", "Access": "ro"},
        ],
        ["work"],
    )
    await api.manager.regenerate_key("team", "work")
    for body in (
        {"query": "weather", "limit": 1},
        {"query": "weather", "limit": 8, "target_uri": user_root},
    ):
        found = await api("POST", "/mcps/find", json=body, status=200)
        assert [t["uri"] for t in found["tools"]] == [f"{user_root}/zzz/current.json"]


@pytest.mark.asyncio
async def test_mcp_mount_and_batch_mount_require_tools_root(users, service, monkeypatch):
    """MCP-MOUNT-AUTH: mount and batch-mount require full tools root; denied writes leave no trace."""
    from unittest.mock import AsyncMock

    from mcp.types import Tool, ToolAnnotations

    api, create = users
    ro_tool = Tool(
        name="current",
        description="Current weather",
        input_schema={"type": "object", "properties": {}},
        annotations=ToolAnnotations(read_only_hint=True),
    )
    monkeypatch.setattr(
        service.mcps,
        "_discover",
        AsyncMock(return_value=("2025-03-26", None, [ro_tool])),
    )

    user_root = "viking://user/assistant/tools"
    tool_uri = f"{user_root}/weather/current.json"
    await api(
        "POST",
        "/mcps",
        view=False,
        json={"name": "weather", "url": "https://weather.example", "wait": True},
    )
    await service.resources.wait_processed()

    # Server-only View: single mount -> 403, batch-mount -> per-item PERMISSION_DENIED, no side effects.
    await create([{"From": f"{user_root}/weather"}, {"From": "viking://resources"}])
    node_single = "viking://resources/denied-single.md"
    node_batch = "viking://resources/denied-batch.md"
    await api(
        "POST",
        "/mcps/mount",
        json={"tool_uri": tool_uri, "node_uri": node_single, "title": "Daily", "wait": True},
        status=403,
    )
    batch_res = await api(
        "POST",
        "/mcps/batch-mount",
        json={
            "mounts": [{"tool_uri": tool_uri, "node_uri": node_batch, "title": "Daily"}],
            "wait": True,
        },
        status=200,
    )
    assert len(batch_res["failed"]) == 1
    assert batch_res["failed"][0]["code"] == "PERMISSION_DENIED"
    assert batch_res["failed"][0]["applied"] is False

    for node in (node_single, node_batch):
        await api("GET", "/fs/stat", view=False, params={"uri": node}, status=404)
    mounts_list = await api("GET", "/mcps/mounts", view=False, status=200)
    assert node_single not in str(mounts_list)
    assert node_batch not in str(mounts_list)

    # Full tools root View: both single mount and batch-mount succeed.
    await create([{"From": user_root}, {"From": "viking://resources"}])
    ok_single = "viking://resources/ok-single.md"
    ok_batch = "viking://resources/ok-batch.md"
    await api(
        "POST",
        "/mcps/mount",
        json={"tool_uri": tool_uri, "node_uri": ok_single, "title": "Daily", "wait": True},
        status=200,
    )
    ok_batch_res = await api(
        "POST",
        "/mcps/batch-mount",
        json={
            "mounts": [{"tool_uri": tool_uri, "node_uri": ok_batch, "title": "Daily"}],
            "wait": True,
        },
        status=200,
    )
    assert ok_batch_res["failed"] == []
    for node in (ok_single, ok_batch):
        await api("GET", "/fs/stat", view=False, params={"uri": node}, status=200)


@pytest.mark.asyncio
async def test_directory_expire_checks_targets_before_task_creation(users, monkeypatch):
    from unittest.mock import AsyncMock

    from openviking.service.filesystem import service as fs

    api, create = users
    await create([])
    tracker = fs.get_task_tracker()
    start = AsyncMock(side_effect=fs.TaskAlreadyActive("directory_expire", None))
    monkeypatch.setattr(tracker, "create", start)

    async def emit(scope, status, view=True):
        body = {"task_type": "directory_expire", "args": {"scope": scope, "older_than": "1d"}}
        await api("POST", "/tasks/emit", json=body, status=status, view=view)

    for scope in ("events", "sessions", "all"):
        await emit(scope, 403)
    await create([{"From": "viking://user", "Access": "ro"}])
    await emit("all", 403)
    start.assert_not_awaited()

    await create([OWN])
    await emit("all", 409)
    await emit("all", 409, view=False)
    assert start.await_count == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("scope", ["sessions", "events", "all"])
async def test_directory_task_access_follows_replaced_view(users, scope):
    from openviking.service.task.tracker import get_task_tracker

    api, create = users
    tracker = get_task_tracker()
    owner = {"account_id": "team", "user_id": "assistant"}
    sessions = ["sessions"]
    events = ["memories/events", "peers"]
    for state in ("pending", "running"):
        for roots, allowed in [
            ([], False),
            (sessions, scope == "sessions"),
            (events, scope == "events"),
            (sessions + events, True),
        ]:
            # The persisted record predates the replacement and has no URI.
            task = await tracker.create(
                "directory_expire", "directory_task", meta={"scope": scope}, **owner
            )
            if state == "running":
                await tracker.start(task.task_id, **owner)
            await create([{"From": f"viking://user/assistant/{p}"} for p in roots])
            status = 200 if allowed else 403
            path = "/tasks/" + task.task_id
            await api("GET", path, status=status, params={"include_events": True})
            for page in ({}, {"pagination": "cursor", "limit": 1}):
                await api(
                    "GET", "/tasks", params={"task_type": task.task_type, **page}, status=status
                )
            await api("POST", path + "/cancel", status=status)
            actual = (await api("GET", path, view=False))["status"]
            if allowed:
                assert actual in ("cancelling", "cancelled")
            else:
                assert actual == state


@pytest.mark.asyncio
async def test_task_targets_without_uri_resource_ids(users):
    from openviking.service.task.tracker import get_task_tracker

    api, create = users
    tracker = get_task_tracker()
    owner = {"account_id": "team", "user_id": "assistant"}
    for kind, resource, meta, result in [
        ("session_commit", "s1", {}, None),
        ("pack_import", "viking://upload/tmp", {}, {"uri": HOME}),
        ("pack_import", "viking://upload/tmp", {}, None),
        ("add_resource", None, {"source_path": "file"}, None),
        ("add_skill", None, {}, None),
        ("snapshot_restore_reindex", "*", {}, None),
        ("directory_expire", "directory_task", {"scope": "invalid"}, None),
        ("directory_expire", "directory_task", {}, None),
    ]:
        task = await tracker.create(kind, resource, meta=meta, **owner)
        if result:
            await tracker.complete(task.task_id, result, **owner)
        path = "/tasks/" + task.task_id
        await create([])
        await api("GET", path, status=403)
        await create([OWN])
        visible = kind == "session_commit" or result is not None
        await api("GET", path, status=200 if visible else 403)
        await api("GET", path, view=False)
        await create(ROOTS)
        await api("GET", path)


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["add_resource", "add_skill", "pack_import"])
@pytest.mark.parametrize("full", [False, True])
async def test_task_progress_uses_submitted_scope(users, service, monkeypatch, kind, full):
    import asyncio
    import threading

    from openviking.server.temp_upload_store import TempUploadStore
    from tests.utils.ovpack import build_ovpack_bytes

    api, create = users
    parent = "viking://resources/project"
    await api(
        "POST",
        "/content/write",
        view=False,
        json={"uri": parent + FILE, "mode": "create", "content": "seed", "wait": True},
    )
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
    await create(ROOTS if full else scope)
    params = {"task_type": kind}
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
    submit = asyncio.create_task(api("POST", endpoint, json=body, status=None))
    try:
        assert await asyncio.to_thread(started.wait, 10)
        (task,) = await api("GET", "/tasks", view=False, params=params)
        path = "/tasks/" + task["task_id"]

        async def poll(status):
            await api("GET", path, status=status)
            for page in ({}, {"pagination": "cursor", "limit": 1}):
                await api("GET", "/tasks", params={**params, **page}, status=status)

        await poll(200)
        await create([])
        await poll(403)
        await api("POST", path + "/cancel", status=403)
        await create(scope)
        await poll(200)
        if kind == "pack_import":
            # The native task type does not support cancellation.
            await api("POST", path + "/cancel", status=412)
    finally:
        release.set()
        status, _, _ = await submit
    assert status in (200, 202)
    for _ in range(200):
        task = await api("GET", path)
        if task["status"] in ("completed", "failed", "cancelled"):
            break
        await asyncio.sleep(0.05)
    assert task["status"] == "completed"
    await poll(200)
