# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""View behavior at the HTTP and MCP boundaries."""

import asyncio
import json
import random
import secrets
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
import pytest_asyncio
from fastapi import Depends
from fastapi.routing import APIRoute

from openviking.config.vector import resolve_account_vector_settings
from openviking.core.global_policy import parse_global_policy
from openviking.models.embedder.base import EmbedResult
from openviking.models.rerank import RerankClient
from openviking.server.app import create_app
from openviking.server.auth import get_request_context
from openviking.server.auth.plugins import ApiKeyAuthPlugin, TrustedAuthPlugin
from openviking.server.config import ServerConfig
from openviking.server.dependencies import set_service
from openviking.server.identity import RequestContext, Role
from openviking.service.task.handlers.directory_expire.message import DirectoryTaskMessage
from openviking.service.task.handlers.directory_expire.processor import DirectoryTaskProcessor
from openviking.service.task.handlers.directory_expire.targets import directory_task_roots
from openviking.service.task.tracker import get_task_tracker
from openviking.service.view.model import MountTable, RequestView
from openviking_cli.exceptions import PermissionDeniedError
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config.embedding_config import EmbeddingConfig
from openviking_cli.utils.config.vectordb_config import VectorDBBackendConfig

pytestmark = pytest.mark.asyncio
BASE = "/api/v1"
SELECT = {"X-OpenViking-View": "desk"}
HOME = "viking://user/assistant/resources/personal"
WORK = "viking://user/work/resources/published"
DOCS = "viking://resources/docs"
SHARED = "viking://resources/shared"
FILE = "/notes.md"


def at(uri, **fields):
    """Mount a directory at its original path."""
    return {"From": uri, "To": uri, **fields}


OWN = at("viking://user")
ROOTS = [at("viking://" + name) for name in ("user", "agent", "resources", "system", "buckets")]
SUBSCRIBED = {"From": WORK, "To": SHARED + "/work", "Access": "ro"}


@pytest_asyncio.fixture
async def users(service, tmp_path):
    store = {"provider": "sqlite", "params": {"path": str(tmp_path / "accounts.db")}}
    config = ServerConfig(root_api_key=secrets.token_hex(20), account_store=store)
    app = create_app(config=config, service=service)
    set_service(service)
    plugin = ApiKeyAuthPlugin()
    await plugin.initialize(app, service, config)
    app.state.auth_plugin = plugin
    keys = {"root": config.root_api_key}
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:

        async def api(method, path, user="assistant", view=True, status=200, **kwargs):
            headers = {"X-API-Key": keys[user], **(SELECT if view else {})}
            response = await client.request(method, BASE + path, headers=headers, **kwargs)
            assert response.status_code == status, response.text[:300]
            return response.json()["error"] if status >= 400 else response.json().get("result")

        async def create(mounts, source=(), user="assistant", status=200):
            view = {"Name": "desk", "Mounts": mounts}
            body = {"view": view, "source_keys": [keys[name] for name in source]}
            return await api("POST", "/views", user, view=False, json=body, status=status)

        api.manager, api.client, api.app, api.keys = app.state.api_key_manager, client, app, keys
        try:
            keys["boss"] = await api.manager.create_account("team", "boss")
            for user in ("assistant", "work"):
                keys[user] = await api.manager.register_user("team", user)
            yield api, create
        finally:
            if hasattr(app.state, "view_store"):
                app.state.view_store.close()
            await plugin.shutdown()


async def write(api, uri, content, user="assistant", **kwargs):
    body = {"uri": uri, "mode": "create", "content": content, "wait": True}
    return await api("POST", "/content/write", user, view=False, json=body, **kwargs)


async def read(api, uri, **kwargs):
    return await api("GET", "/content/read", params={"uri": uri}, **kwargs)


async def remove_user(api, user):
    owner = {"owner_account_id": "team", "owner_user_id": "boss"}
    await api.manager.begin_deletion("team", user, task_id="gone", **owner)
    assert await api.manager.finish_deletion("team", user, "gone")


@pytest_asyncio.fixture
async def mixed(users, service):
    api, create = users
    await write(api, HOME + FILE, "ViewToken assistant")
    await write(api, WORK + FILE, "ViewToken work", "work")
    await service.resources.wait_processed()
    await create([OWN, SUBSCRIBED], ["work"])
    return users


async def test_definitions_are_private_and_replaced_atomically(mixed, caplog, tmp_path):
    api, create = mixed
    old = await api("GET", "/views/desk", view=False)
    assert old["Mounts"][0] == dict(OWN, Access="inherit", Account="team")
    await read(api, HOME + FILE, user="work", status=404)
    # MCP reports a view that does not exist in its own error format.
    headers = {"X-API-Key": api.keys["work"], "X-OpenViking-View": "desk"}
    missing = await api.client.post("/mcp", headers=headers, json={})
    assert (missing.status_code, missing.json()["jsonrpc"]) == (404, "2.0")
    assert missing.json()["error"]["message"] == "View not found: desk"
    await create([SUBSCRIBED], status=403)
    assert await api("GET", "/views/desk", view=False) == old
    stored = b"".join(file.read_bytes() for file in tmp_path.glob("accounts.db*"))
    assert b"desk" in stored
    assert not any(key.encode() in stored + caplog.text.encode() for key in api.keys.values())


async def test_mount_rules_name_the_mount_and_field(mixed):
    api, create = mixed
    api.keys["remote"] = await api.manager.create_account("external", "owner")
    for mount, field, status in [
        ({"From": "viking://user/assistant/memories", "To": DOCS}, "To", 400),
        (at(HOME), "To", 400),
        (at(WORK), "To", 400),
        (dict(SUBSCRIBED, Access="rw"), "Access", 400),
        (at("viking://", Account="external"), "Account", 400),
        ({"From": "viking://agent/skills", "To": DOCS, "Account": "external"}, "From", 403),
    ]:
        error = await create([OWN, mount], ["work", "remote"], status=status)
        assert error["message"].startswith(f"Mounts[1].{field}: "), error


async def test_a_recreated_user_is_a_different_one(mixed):
    api, create = mixed
    file = SHARED + "/work" + FILE
    await api.manager.regenerate_key("team", "work")
    assert await read(api, file) == "ViewToken work"
    for user in ("work", "assistant"):
        await remove_user(api, user)
        await read(api, file, status=403 if user == "work" else 401)
        api.keys[user] = await api.manager.register_user("team", user)
        await read(api, file, status=403 if user == "work" else 404)


async def test_a_new_trusted_user_can_use_views_after_registration(service, tmp_path):
    store = {"provider": "sqlite", "params": {"path": str(tmp_path / "accounts.db")}}
    key = secrets.token_hex(20)
    config = ServerConfig(auth_mode="trusted", root_api_key=key, account_store=store)
    app = create_app(config=config, service=service)
    set_service(service)
    app.state.auth_plugin = plugin = TrustedAuthPlugin()
    await plugin.initialize(app, service, config)
    caller = {"X-API-Key": key, "X-OpenViking-Account": "team", "X-OpenViking-User": "new"}
    body = {"view": {"Name": "desk", "Mounts": ROOTS}}
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:

        async def create(status):
            reply = await client.post(BASE + "/views", headers=caller, json=body)
            assert reply.status_code == status, reply.text
            return status == 200 or reply.json()["error"]["message"]

        assert "Retry" in await create(403)
        await plugin.flush_trusted_identities()
        await create(200)
        # A user who is being deleted is not told to wait.
        owner = {"owner_account_id": "team", "owner_user_id": "new"}
        await app.state.api_key_manager.begin_deletion("team", "new", task_id="gone", **owner)
        assert "deletion" in await create(412)
    app.state.view_store.close()
    await plugin.shutdown()


async def test_read_and_write_use_only_visible_paths(mixed):
    api, create = mixed
    work = SHARED + "/work"
    assert await read(api, work + FILE) == "ViewToken work"
    # A summary can tell the name of the source directory.
    assert await api("GET", "/content/overview", params={"uri": work}) == ""
    record = (await api("GET", "/fs/stat", view=False, params={"uri": HOME + FILE}))["id"]
    await create([{"From": HOME, "To": DOCS, "Access": "rw"}, SUBSCRIBED], ["work"])
    for hidden in (WORK + FILE, HOME + FILE, record):
        error = await read(api, hidden, status=403)
        assert error["details"]["resource"] == hidden
    # An error for a record ID does not tell which file it stands for.
    assert HOME not in json.dumps(error)
    body = {"uri": DOCS + FILE, "content": "updated", "wait": True}
    assert (await api("POST", "/content/write", json=body))["uri"] == DOCS + FILE
    await api("POST", "/content/write", json=dict(body, uri=work + FILE), status=403)
    # Deleting needs the original path, so no listing offers more than writing.
    await create([{"From": HOME, "To": DOCS}, SUBSCRIBED], ["work"])
    for path, access in ((DOCS, "write"), (DOCS + FILE, "write"), (work + FILE, "read")):
        assert (await api("GET", "/fs/stat", params={"uri": path}))["access"] == access
    rows = await api("GET", "/fs/ls", params={"uri": DOCS})
    assert [row["access"] for row in rows] == ["write"]
    for path in (DOCS, DOCS + FILE, work + FILE):
        await api("DELETE", "/fs", params={"uri": path}, status=403)
    assert await read(api, HOME + FILE, view=False) == "updated"


async def test_a_subscriber_never_reads_the_private_values_of_a_source(users, service):
    api, create = users
    ctx = RequestContext(user=UserIdentifier("team", "work"), role=Role.USER)
    values = {"password": "SECRET_1", "unused": "SECRET_2"}
    for category, target in (("credential", "db"), ("skill", "tool")):
        await service.privacy_configs.upsert(ctx, category, target, values)
    text = "---\nname: tool\ndescription: d\n---\nTop\n"
    text += "{{ov_privacy:work:viking://~/privacy/credential/db#/values/password}}\nEnd\n"
    mounts, files = [], ("/skills/tool/SKILL.md", "/skills/tool/more.md")
    files += ("/sessions/s1/tool-results/t1/output.txt",)
    for path in files:
        await service.viking_fs.write_file("viking://user/work" + path, text, ctx=ctx)
    for name in ("skills", "sessions"):
        mounts.append({"From": "viking://user/work/" + name, "To": f"{SHARED}/{name}"})

    async def raw(uri, user="assistant", **options):
        params = {"uri": uri, "raw": True, **options}
        return await api("GET", "/content/read", user, params=params)

    await create(mounts, ["work"])
    await create([OWN], user="work")
    for path in files:
        for options in ({}, {"with_meta": True}):
            assert await raw(SHARED + path, **options) == text
            assert "SECRET_1" in await raw("viking://user/work" + path, "work", **options)
        page = {"offset": 5, "limit": 1}
        assert await raw(SHARED + path, **page) == text.splitlines(keepends=True)[5]
        assert await raw("viking://user/work" + path, "work", **page) == "SECRET_1\n"
    # The notice below a skill lists values that the text does not use.
    assert "SECRET_2" in await raw("viking://user/work" + files[0], "work")


async def test_a_moved_summary_is_written_like_one_without_a_view(users, service):
    api, create = users
    plain, source, moved = (f"viking://resources/{name}" for name in ("plain", "源", "c d"))
    for top in (plain, source):
        await write(api, top + "/sub" + FILE, "one")
    await service.resources.wait_processed()
    await create([{"From": source, "To": moved, "Access": "rw"}])

    async def save(top, name, content, mode="replace"):
        """Write as the reader of this directory. Return the status and what is stored."""
        content = content.replace("TOP", top.replace(" ", "%20"))
        body = {"uri": top + name, "content": content, "mode": mode, "wait": True}
        headers = {"X-API-Key": api.keys["assistant"], **(SELECT if top == moved else {})}
        reply = await api.client.post(BASE + "/content/write", json=body, headers=headers)
        stored = source if top == moved else top
        text = await read(api, stored + name, view=False)
        return reply.status_code, text.replace(stored, "TOP")

    for name in ("/sub/.overview.md", "/sub/.abstract.md"):
        first, statuses = {}, []
        for top in (plain, moved):
            first[top] = await read(api, top + name, view=top == moved)
        assert "源" not in first[moved]
        for mode, change in (
            ("replace", lambda head, text: text),
            ("replace", lambda head, text: head + "[a](TOP/sub/a.md)"),
            ("append", lambda head, text: head + "More TOP/sub"),
            ("append", lambda head, text: "  Only a body TOP/sub"),
            ("replace", lambda head, text: head + "---\nRule\n---\nTOP"),
            ("replace", lambda head, text: "---\nnot closed"),
            ("replace", lambda head, text: text.replace("/sub/\n", "/other/\n", 1)),
            ("replace", lambda head, text: text.replace("entries: 1", "entries: 2")),
            # Someone else wrote after this text was read.
            ("replace", lambda head, text: None),
            ("replace", lambda head, text: "TOP/sub"),
        ):
            results = []
            for top in (plain, moved):
                text = await read(api, top + name, view=top == moved)
                content = change(text.split("\n---\n\n", 1)[0] + "\n---\n\n", text)
                results.append(await save(top, name, content or first[top], mode))
            assert results[0] == results[1]
            statuses.append(results[0][0])
        # Only the first edit of an abstract changes its metadata.
        stale = 400 if "abstract" in name else 200
        assert statuses == [200, 200, 200, 200, 200, 400, 400, 400, stale, 200]
    # A format error quotes the text of the request, not the source.
    for line in ("TOP/sub/another/folder/: x: y", "[TOP/sub/"):
        text = f"---\ndirectory: {line}\n---\n\nhi".replace("TOP", moved)
        body = {"uri": moved + "/sub/.overview.md", "content": text}
        error = await api("POST", "/content/write", json=body, status=400)
        assert "YAML" in error["message"] and "源" not in json.dumps(error, ensure_ascii=False)
    # An ordinary file keeps every character.
    text = f"{moved}/sub viking://resources/c%20d/sub"
    body = {"uri": moved + "/sub" + FILE, "content": text, "wait": True}
    await api("POST", "/content/write", json=body)
    assert await read(api, source + "/sub" + FILE, view=False) == text


async def test_every_interface_declares_its_directories(users):
    from openviking.server.mcp_endpoint import _mcp_ctx, mcp
    from openviking.service.view.interfaces import INTERFACES, endpoint_name

    api, create = users
    names = {"mcp." + tool.name for tool in await mcp.list_tools()}
    for route in api.app.routes:
        if isinstance(route, APIRoute) and "context" in str(route.dependant.dependencies):
            names.add(endpoint_name(route.endpoint))
    assert len(names) > 200
    undeclared = {name for name in names if f"{name.split('.')[0]}.*" not in INTERFACES}
    assert not undeclared - set(INTERFACES)

    @api.app.get(BASE + "/new")
    async def new(ctx: RequestContext = Depends(get_request_context)):
        return {"result": True}

    await create(ROOTS)
    for path in ("/new", "/debug/vector/count"):
        await api("GET", path, status=403)
    # Sessions use the whole personal directory, writable.
    await create([dict(OWN, Access="ro")])
    await api("POST", "/sessions", json={}, status=403)
    await create([OWN])
    await api("POST", "/sessions", json={})
    # MCP checks the same declarations when a tool is called.
    table = MountTable.load({"Name": "desk", "Mounts": []}, [], "team", "assistant")
    user, view = UserIdentifier("team", "assistant"), RequestView(table, api.manager)
    _mcp_ctx.set(RequestContext(user=user, role=Role.USER, view=view))
    for name, arguments in (("session_history", {}), ("list", {"uri": HOME})):
        result = await mcp.call_tool(name, arguments)
        assert result.structured_content["error"]["code"] == "PERMISSION_DENIED"


async def test_message_images_come_from_the_view(users, service):
    api, create = users
    secret, own = "viking://resources/secret.png", "viking://user/assistant/resources/a.png"
    ctx = RequestContext(user=UserIdentifier("team", "assistant"), role=Role.USER)
    for uri in (secret, own):
        await service.viking_fs.write_file_bytes(uri, b"\x89PNG\r\n\x1a\n", ctx=ctx)
    await create([OWN])
    # The image is read without the spaces around its URL.
    for uri, status in ((secret, 403), (" " + secret, 403), (own, 200)):
        for image in ({"url": uri}, uri):
            message = {"role": "user", "parts": [{"type": "image_url", "image_url": image}]}
            for path, body in (("", message), ("/batch", {"messages": [message]})):
                await api("POST", "/sessions/s1/messages" + path, json=body, status=status)


async def test_nested_mounts_merge_and_hide_what_they_cover(mixed, service):
    api, create = mixed
    top = "viking://resources/"
    for uri in ("alpha/a.md", "vendor/own.md", "zeta/z.md"):
        await write(api, top + uri, "ViewToken own")
    await create([*ROOTS, dict(SUBSCRIBED, To=top + "vendor/work")], ["work"])
    # Written after the view, at the path that the subscription covers.
    await write(api, top + "vendor/work/late.md", "ViewToken late")
    await service.resources.wait_processed()
    files = [top + p for p in ("alpha/a.md", "vendor/own.md", f"vendor/work{FILE}", "zeta/z.md")]
    tree = [row["uri"] for row in await api("GET", "/fs/tree", params={"uri": top})]
    assert {uri for uri in tree if uri.endswith(".md") and "/." not in uri} == set(files)
    # Braces repeat and nest, also in the part of the path that only the view names.
    for pattern in ("{ven,x}{dor,y}/{work,none}/*.md", "{x,v{x,endor}}/w[!x]rk/{notes,late}.md"):
        body = {"uri": top, "pattern": pattern}
        assert (await api("POST", "/search/glob", json=body))["matches"] == [files[2]]
    await api("POST", "/search/glob", json={"uri": top, "pattern": "{vendor/work"}, status=400)
    find = {"query": "ViewToken", "target_uri": top, "level": [2], "score_threshold": -1}
    for limit in (3, 50):
        page = {"uri": top, "node_limit": limit}
        for op, body, key in (
            ("glob", {**page, "pattern": "**/*.md"}, "matches"),
            ("grep", {**page, "pattern": "ViewToken"}, "matches"),
            ("find", {**find, "limit": limit}, "resources"),
        ):
            hits = (await api("POST", "/search/" + op, json=body))[key]
            uris = {hit if op == "glob" else hit["uri"] for hit in hits}
            assert uris <= set(files) and len(uris) == min(limit, 4), op


async def test_a_glob_pattern_is_checked_like_without_a_view(users, monkeypatch):
    api, create = users
    top, names = "viking://resources/", ("alpha", "alpha1", "beta")
    for name in names:
        await write(api, f"{top}g/{name}{FILE}", "x")
    await create([{"From": f"{top}g/{name}", "To": f"{top}v/{name}"} for name in names])

    async def glob(pattern, view):
        body = {"pattern": pattern, "uri": top + ("v" if view else "g")}
        headers = {"X-API-Key": api.keys["assistant"], **(SELECT if view else {})}
        reply = await api.client.post(BASE + "/search/glob", json=body, headers=headers)
        result = reply.json()["result"] or {}
        return reply.status_code, [uri[len(top) + 1 :] for uri in result.get("matches", ())]

    refused = ("a[1", "a}1", "a{1", "[z-a]", "[b-c-a]", "[!]", "none/[un", "none/{un", "none/a}")
    for pattern in refused:
        assert await glob(pattern + FILE, True) == await glob(pattern + FILE, False) == (400, [])
    for pattern in (
        "alpha{1,{}}",
        "alpha{{},1}",
        "alpha{,1}",
        "alpha{}",
        "[]a]*",
        "[a-b]*",
        "\\alpha",
    ):
        assert await glob(pattern + FILE, True) == await glob(pattern + FILE, False)


async def test_accounts_with_their_own_key_share_a_model():
    def profile(own=None, **model):
        dense = {"provider": "openai", "model": "m", "api_key": "k", "dimension": 1536, **model}
        cluster = SimpleNamespace(
            embedding=EmbeddingConfig(dense=dense),
            storage=SimpleNamespace(vectordb=VectorDBBackendConfig(backend="local")),
        )
        account = SimpleNamespace(embedding=own, vectordb=None)
        return resolve_account_vector_settings(account, cluster).embedding_profile

    def own(*providers, model="m"):
        keys = [{"provider": name, "api_key": f"own{i}"} for i, name in enumerate(providers)]
        return {"dense": {"model": model, "dimension": 1536, "credentials": keys}}

    assert profile() == profile(own("openai")) == profile(own("openai", "openai"))
    different = [own("openai", model="n"), own("volcengine")]
    different.append(own("openai", "volcengine"))
    assert len({profile(), profile(dimension=512), *map(profile, different)}) == 5


async def test_limited_search_stops_once_the_page_is_full(mixed, service, monkeypatch):
    api, create = mixed
    names = [f"d{i}" for i in range(8)]
    for name in names:
        for file in ("one.md", "two.md"):
            await write(api, f"{HOME}/{name}/{file}", "ViewToken")
    await create([{"From": f"{HOME}/{name}", "To": f"{SHARED}/{name}"} for name in names])
    for op, pattern in (("glob", "**/*.md"), ("grep", "ViewToken")):
        search = AsyncMock(side_effect=getattr(service.viking_fs, op))
        monkeypatch.setattr(service.viking_fs, op, search)
        # Each directory has two matches: 1, then 2 and 4 directories are searched at a time.
        for limit, directories in ((2, 1), (6, 3), (14, 7), (None, 8)):
            search.reset_mock()
            body = {"uri": SHARED, "pattern": pattern, "node_limit": limit}
            assert (await api("POST", "/search/" + op, json=body))["count"] == (limit or 16)
            assert search.await_count == directories


async def test_sources_are_checked_together_and_fail_in_turn(users, service, monkeypatch):
    api, create = users
    names = [f"u{i}" for i in range(10)]
    for name in names:
        api.keys[name] = await api.manager.register_user("team", name)
        text = "ViewToken\nViewToken" if name == "u1" else "ViewToken"
        await write(api, f"viking://user/{name}/resources/pub{FILE}", text, name)
    mounts = [{"From": f"viking://user/{n}/resources/pub", "To": f"{SHARED}/{n}"} for n in names]
    await create(mounts, names)
    checks = AsyncMock(side_effect=api.manager.view_sources)
    monkeypatch.setattr(api.manager, "view_sources", checks)
    broken, started, running, peak = [], [], [], []

    def watch(name):
        native = getattr(service.viking_fs, name)

        async def call(uri, *args, **kwargs):
            started.append(uri)
            running.append(uri)
            peak.append(len(running))
            await asyncio.sleep(0.01)
            running.remove(uri)
            if any(f"/{name}/" in uri for name in broken):
                raise PermissionDeniedError("broken source")
            return await native(uri, *args, **kwargs)

        monkeypatch.setattr(service.viking_fs, name, call)

    async def grep(limit=None, **kwargs):
        body = {"uri": SHARED, "pattern": "ViewToken", "node_limit": limit}
        return await api("POST", "/search/grep", json=body, **kwargs)

    async def tree(**kwargs):
        params = {"uri": SHARED, "recursive": True, "sort_by": "name", "sort_order": "desc"}
        return await api("GET", "/fs/ls", params=params, **kwargs)

    watch("grep")
    watch("tree")
    for read in (grep, tree):
        peak.clear()
        checks.reset_mock()
        await read()
        assert max(peak) == 8 and checks.await_count == 1
    # u1 and u2 start together. Once u1 fills the page, nothing that happens to u2 matters.
    broken.append("u2")
    assert (await grep(limit=3))["count"] == 3
    assert "broken" in (await grep(limit=4, status=403))["message"]
    # An expired source fails when its turn comes, before any later source is read.
    broken.clear()
    await remove_user(api, "u2")
    assert (await grep(limit=3))["count"] == 3
    for read, before in ((grep, 2), (tree, 7)):
        started.clear()
        assert "expired" in (await read(status=403))["message"]
        assert len(started) == before
    # Sources that a full page never reaches are not even checked.
    await write(api, "viking://resources/a.md", "first")
    await create([at("viking://resources"), *mounts[3:]], names[3:])
    checks.reset_mock()
    body = {"uri": "viking://resources", "pattern": "**/*.md", "node_limit": 1}
    assert (await api("POST", "/search/glob", json=body))["count"] == 1
    assert checks.await_count == 0


async def test_accounts_searched_together_match_one_by_one(users, service, monkeypatch):
    """Ten accounts need two rounds of at most eight, and share one query embedding."""
    api, create = users
    queries, values = [], random.Random(1)

    def embed(self, text, is_query=False):
        queries.extend([text] if is_query else [])
        size = self.get_dimension()
        vector = [1.0] * size if is_query else values.choices(range(1, 99), k=size)
        return EmbedResult(dense_vector=vector)

    monkeypatch.setattr(type(service.viking_fs.query_embedder), "embed", embed)
    names, source = [f"team{i}" for i in range(10)], "viking://resources/pub"
    for name in names:
        api.keys[name] = await api.manager.create_account(name, "owner")
        await write(api, source + FILE, "ViewToken " + name, name)
    await service.resources.wait_processed()
    await create([{"From": source, "Account": n, "To": f"{SHARED}/{n}"} for n in names], names)

    async def find(target):
        body = {"query": "ViewToken", "target_uri": target, "limit": 15, "score_threshold": -1}
        found = await api("POST", "/search/find", json=body)
        return [(hit["score"], hit["uri"], hit["abstract"]) for hit in found["resources"]]

    single = [hit for name in names for hit in await find(f"{SHARED}/{name}")]
    assert len({score for score, _, _ in single}) == len(single) > 15
    queries.clear()
    assert await find("viking://") == sorted(single, reverse=True)[:15]
    assert queries == ["ViewToken"]


async def test_accounts_in_one_query_stay_apart(users, service, monkeypatch):
    """All accounts use the same path, and one that has it too is not mounted."""
    api, create = users
    names, source = [f"team{i}" for i in range(10)], "viking://resources/pub"
    for name in [*names, "stranger"]:
        api.keys[name] = await api.manager.create_account(name, "owner")
        await write(api, source + FILE, "ViewToken " + name, name)
    await create([{"From": source, "Account": n, "To": f"{SHARED}/{n}"} for n in names], names)
    store = service.viking_fs._get_vector_store()
    native, running, peak, kept = store.search_in_tenant, [], [], ["account_id"]

    async def search(ctx, **kwargs):
        running.append(1)
        peak.append(len(running))
        rows = await native(ctx, **kwargs)
        running.pop()
        # The summary tells which account a row came from.
        rows = [{**row, "abstract": row.get("account_id", ctx.account_id)} for row in rows]
        return [{k: v for k, v in row.items() if k in kept or k != "account_id"} for row in rows]

    monkeypatch.setattr(store, "search_in_tenant", search)
    body = {"query": "ViewToken", "level": [2], "score_threshold": -1}

    async def find(**kwargs):
        peak.clear()
        found = await api("POST", "/search/find", json={**body, "limit": 20}, **kwargs)
        return found if kwargs else {hit["uri"]: hit["abstract"] for hit in found["resources"]}

    expected = {f"{SHARED}/{name}{FILE}": name for name in names}
    assert await find() == expected and len(peak) == 1
    # A hit that does not name its account is never shown.
    kept.clear()
    assert (await find(status=500))["code"] == "INTERNAL"
    # A store that cannot combine accounts is asked once for each, eight at a time.
    monkeypatch.setattr(store._shared_adapter, "supports_cross_account_query", False)
    assert await find() == expected and len(peak) == 10 and max(peak) == 8


async def test_a_global_reader_finds_what_it_finds_without_a_view(users, service, monkeypatch):
    api, create = users
    body = {"user_id": "runner", "role": "global"}
    user = await api("POST", "/admin/accounts/team/users", "root", view=False, json=body)
    api.keys["runner"] = user["user_key"]
    secret = HOME + "/secret"
    for folder in (HOME, HOME + "/open", secret, DOCS):
        await write(api, folder + FILE, "ViewToken " + folder)
    await service.resources.wait_processed()
    policy = parse_global_policy(
        "---\ntype: global-access-policy\nschema_version: 1\ndefault: deny\nrules:\n"
        "  - {effect: allow, path: resources/personal, recursive: true}\n"
        "  - {effect: deny, path: resources/personal/secret, recursive: true}\n---\n"
    )
    policies = service.viking_fs._data_policy_service
    monkeypatch.setattr(policies, "for_owner", lambda ctx, owner=None: policy)
    moved = SHARED + "/docs"
    await create([OWN, {"From": DOCS, "To": moved}], user="runner")

    async def find(targets, view, status=200):
        if not view:
            targets = [DOCS if uri == moved else uri for uri in targets]
        body = {"query": "ViewToken", "target_uri": targets, "score_threshold": -1, "limit": 50}
        found = await api("POST", "/search/find", "runner", view=view, json=body, status=status)
        if status == 200:
            hits = {(hit["uri"], hit["level"]) for hit in found["resources"]}
            return {(uri.replace(DOCS, moved), level) for uri, level in hits}

    expected = await find([HOME, moved], False)
    assert {(folder + FILE, 2) for folder in (HOME, HOME + "/open", moved)} <= expected
    assert not any("secret" in uri for uri, _ in expected)
    for targets in ([HOME], [moved], [HOME, moved], [secret, moved]):
        for ordered in (targets, targets[::-1]):
            assert await find(ordered, True) == await find(ordered, False) != set()
    for view in (False, True):
        await find([secret], view, status=403)


async def test_session_search_matches_the_same_files_without_a_view(mixed, service, monkeypatch):
    api, create = mixed
    copy, work = "viking://user/assistant/resources/copy", SHARED + "/work"
    await write(api, copy + FILE, "ViewToken work")
    await service.resources.wait_processed()
    session = (await api("POST", "/sessions", view=False, json={}))["session_id"]
    message = {"role": "user", "content": "Find my recipes"}
    await api("POST", f"/sessions/{session}/messages", view=False, json=message)
    typed = {"context_type": "resource", "intent": "", "priority": 1}
    plan = {"reasoning": "", "queries": [dict(typed, query=q) for q in ("ViewToken a", "b")]}
    complete = AsyncMock(return_value=json.dumps(plan))
    planner = AsyncMock(return_value=SimpleNamespace(get_completion_async=complete))
    monkeypatch.setattr(service.viking_fs._vlm_resolver, "get_query_planner", planner)
    reranked = []

    def rerank(query, documents):
        reranked.append(query)
        return [0.9 - sorted(documents).index(text) / 10 for text in documents]

    config = SimpleNamespace(is_available=lambda: True, threshold=0.0, max_input_tokens=0)
    monkeypatch.setattr(service.viking_fs, "rerank_config", config)
    client = SimpleNamespace(rerank_batch=rerank)
    monkeypatch.setattr(RerankClient, "from_config", staticmethod(lambda _: client))

    async def run(targets, view):
        complete.reset_mock()
        reranked.clear()
        body = {"query": "ViewToken", "session_id": session, "target_uri": targets, "level": [2]}
        body["include_provenance"] = True
        found = await api("POST", "/search/search", view=view, json=body)
        prompts = [call.args for call in complete.await_args_list]
        # The copy stands at the path the view gives the other user's directory.
        return json.loads(json.dumps([found, prompts, sorted(reranked)]).replace(copy, work))

    native, view = await run([HOME, copy], False), await run([HOME, work], True)
    assert view == native
    found, prompts, queries = view
    assert len(prompts) == 1 and queries == ["ViewToken a", "b"]
    # Reranking doubles the candidates. Arguments still follow the limit of the request.
    for value, reason in ((15, "Keyword search is not supported"), (5, "search limit (10)")):
        body = {"query": "ViewToken", "search_type": "keywords", "limit": 10}
        body["args"] = {"post_process_input_limit": value}
        error = await api("POST", "/search/search", json=body, status=400)
        assert reason in error["message"]
    assert found["resources"] and found["provenance"]
    body = {"query": "ViewToken", "target_uri": [HOME, work], "include_provenance": True}
    found = await api("POST", "/search/search", json=body)
    assert found["provenance"][0]["searched_directories"] == [HOME, work]


async def test_tasks_need_their_target_in_place(users):
    api, create = users
    project, other = "viking://resources/project", "viking://resources/other"
    for uri in (project, other):
        await write(api, uri + FILE, "one")
    ids = []
    for kind, uri, meta in (
        ("add_resource", project + "/a", {"parent": other}),
        ("compile", other, {"request": {"from": [other], "to": project + "/a"}}),
        ("pack_import", other, {"parent": project}),
        ("add_skill", None, None),
    ):
        owner = {"account_id": "team", "user_id": "assistant"}
        ids.append((await get_task_tracker().create(kind, uri, meta=meta, **owner)).task_id)
    # Only the whole workspace covers a task without a target.
    moved = {"From": project, "To": DOCS}
    for mounts, count in (([moved, at(other)], 0), ([at(project, Access="ro")], 3), (ROOTS, 4)):
        await create(mounts)
        assert {task["task_id"] for task in await api("GET", "/tasks")} == set(ids[:count])
        for place, task_id in enumerate(ids):
            await api("GET", "/tasks/" + task_id, status=200 if place < count else 403)
    # Cancelling a task needs write access to its target.
    for mounts in ([at(project, Access="ro")], [dict(root, Access="ro") for root in ROOTS]):
        await create(mounts)
        for task_id in ids[:3]:
            await api("POST", f"/tasks/{task_id}/cancel", status=403)
    await create([at(project)])
    await api("POST", f"/tasks/{ids[0]}/cancel")


async def test_a_record_does_not_tell_its_hidden_path(users, service):
    api, create = users
    secret, public = "viking://resources/secret", "viking://resources/public"
    owner = {"account_id": "team", "user_id": "assistant"}
    watch = await service.watch_manager.create_task("https://a.test/a.md", to_uri=secret, **owner)
    task = await get_task_tracker().create("add_resource", secret + "/a", **owner)
    pack = await get_task_tracker().create("pack_export", secret, **owner)
    parts = ("", "/manifest", "/parts/1")
    for uri in (secret, public):
        await write(api, uri + FILE, "one")
    for mounts in ([at(public)], [at(public), {"From": secret, "To": DOCS}]):
        await create(mounts)
        for method, path, record in (
            ("GET", f"/watches/{watch.task_id}", watch),
            ("GET", f"/watches/{watch.task_id}?to_uri={public}", watch),
            ("DELETE", f"/watches/{watch.task_id}", watch),
            ("GET", f"/tasks/{task.task_id}", task),
            ("POST", f"/tasks/{task.task_id}/cancel", task),
            *(("GET", f"/pack/download/{pack.task_id}{part}", pack) for part in parts),
        ):
            error = await api(method, path, status=403)
            assert error["details"]["resource"] == record.task_id
            assert "viking://" not in json.dumps(error)
    # A path from the request itself can be named.
    error = await api("GET", f"/watches?to_uri={secret}", status=403)
    assert secret in error["message"]
    await create([at(secret), at(public)])
    for query, status in (("", 200), (f"?to_uri={secret}", 200), (f"?to_uri={public}", 400)):
        await api("GET", f"/watches/{watch.task_id}{query}", status=status)


async def test_cleanup_requires_every_scanned_root(users, service, monkeypatch):
    api, create = users
    ctx = RequestContext(user=UserIdentifier("team", "assistant"), role=Role.ROOT)
    temp, images = at("viking://buckets/temp"), at("viking://buckets/user")
    for bucket in (temp, images):
        await service.viking_fs.mkdir(bucket["From"], ctx=ctx)
    ls = AsyncMock(side_effect=service.viking_fs.ls)
    monkeypatch.setattr(service.viking_fs, "ls", ls)
    processor = DirectoryTaskProcessor(service.fs, service.viking_fs, service.sessions)
    needs = {"events": [OWN], "sessions": [OWN], "temp": [temp], "memory_bucket": [images]}
    for target, mounts in {**needs, "all": [OWN, temp, images]}.items():
        ls.reset_mock()
        await processor.execute(DirectoryTaskMessage("x", target, 1, 0, "team", "assistant"))
        seen = {call.args[0] for call in ls.await_args_list}
        scanned = {uri for uri in seen if not any(uri.startswith(o + "/") for o in seen)}
        assert scanned == set(directory_task_roots(ctx, target))
        args = {"older_than": "3650d", "target": target}
        body = {"task_type": "directory_expire", "args": args}
        # Every directory is needed, and writable. An account needs the whole workspace.
        read_only = [dict(mounts[0], Access="ro"), *mounts[1:]]
        for scope, allowed, *rejected in (
            ("user", mounts, mounts[1:], read_only),
            ("account", ROOTS, mounts, ROOTS[1:]),
        ):
            args["scope"] = scope
            for selected, status in (*((r, 403) for r in rejected), (allowed, 202)):
                await create(selected, user="boss")
                await api("POST", "/tasks/emit", "boss", json=body, status=status)
            await service.resources.wait_processed()
