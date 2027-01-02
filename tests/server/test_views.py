# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""View behavior at the HTTP and MCP boundaries."""

import json
import random
import re
import secrets
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
import pytest_asyncio
from fastapi import Depends
from fastapi.routing import APIRoute

from openviking.models.embedder.base import EmbedResult
from openviking.models.rerank import RerankClient
from openviking.server.app import create_app
from openviking.server.auth import get_request_context
from openviking.server.auth.plugins import ApiKeyAuthPlugin
from openviking.server.config import ServerConfig
from openviking.server.dependencies import set_service
from openviking.server.identity import RequestContext, Role
from openviking.server.temp_upload_store import TempUploadStore
from openviking.service.task.tracker import get_task_tracker
from openviking.service.view.model import MountTable, RequestView
from openviking_cli.session.user_id import UserIdentifier
from tests.utils.ovpack import build_ovpack_bytes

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


async def test_a_mount_covers_a_directory_but_not_a_file(mixed, service):
    api, create = mixed
    outer, other = HOME + "/a_a", HOME + "/other"
    place, covered = outer + "/b", outer + "/b/own.md"
    await create([OWN, dict(SUBSCRIBED, To=place)], ["work"])
    await api("GET", "/fs/stat", view=False, params={"uri": place}, status=404)
    for uri in (covered, other + FILE):
        await write(api, uri, "own")
    for target, at_fault in ((covered, covered), (covered + "/c", f"A parent of {covered}/c")):
        error = await create([dict(SUBSCRIBED, To=target)], ["work"], status=400)
        assert error["message"] == f"Mounts[0].To: {at_fault} is a file"
    await create([*ROOTS, *(dict(SUBSCRIBED, To=to) for to in (place, DOCS + "/b"))], ["work"])
    assert await read(api, place + FILE) == "ViewToken work"
    await read(api, covered, status=404)
    # What the mount covers must not change with the directory around it.
    spaced = {"uri": HOME + "/a a/b/own.md", "content": "new"}
    await api("POST", "/content/write", json=spaced, status=403)
    move, into = {"from_uri": outer, "to_uri": HOME + "/c"}, {"from_uri": other, "to_uri": outer}
    rules = {"from": [outer], "to": "viking://~/memories/rules"}
    for method, path, args in (
        ("POST", "/compile", {"json": rules}),
        ("POST", "/compile", {"json": dict(rules, to=other, skill="viking://~/skills/s")}),
        ("DELETE", "/fs", {"params": {"uri": outer, "recursive": True}}),
        ("POST", "/fs/mv", {"json": move}),
        ("POST", "/fs/mv", {"json": into}),
        ("POST", "/fs/cp", {"json": dict(into, recursive=True)}),
        ("POST", "/resources", {"json": {"path": "https://a.test/a.md", "to": HOME + "/a a"}}),
    ):
        error = await api(method, path, status=409, **args)
        assert error["message"].startswith(f"{place} is mounted inside {outer}. ")
    service.pack_tasks.upload_store = TempUploadStore.build(api.app.state.config)
    pack = {"files": {"file": build_ovpack_bytes("docs")}, "data": {"upload_mode": "shared"}}
    upload = await api("POST", "/resources/temp_upload", **pack)
    body = {"temp_file_id": upload["temp_file_id"], "parent": "viking://resources", "wait": False}
    task = await api("POST", "/pack/import", json=body)
    task = await get_task_tracker().wait(task["task_id"], "team", "assistant", timeout=20)
    assert task.result["code"] == "CONFLICT"
    await api("POST", "/fs/mv", view=False, json=move)
    assert await read(api, HOME + "/c/b/own.md") == "own"


async def test_directory_operations_never_reach_what_a_mount_covers(mixed, service):
    api, create = mixed
    clean, covered = "viking://resources/clean", DOCS + "/b/own.md"
    for uri in (covered, clean + FILE):
        await write(api, uri, "own")
    export = await api("POST", "/pack/export", view=False, json={"uri": DOCS, "wait": False})
    await get_task_tracker().wait(export["task_id"], "team", "assistant", timeout=20)
    vendor = "viking://resources/vendor"
    mounts = [dict(SUBSCRIBED, To=uri + "/b") for uri in (DOCS, vendor)]
    await create([*ROOTS, *mounts], ["work"])
    # This directory was only in the view, as the parent of a mount.
    await api("POST", "/fs/mkdir", json={"uri": vendor})
    await service.resources.wait_processed()
    commit = {"message": "m", "paths": ["viking://resources"]}
    await api("POST", "/snapshot/commit", view=False, json=commit)
    preview = {"source_commit": "main", "dry_run": True}
    # The same requests work on a directory without a mount.
    for uri, status in ((DOCS, 409), (clean, 200)):
        for method, path, args in (
            ("GET", f"/snapshot/diff-paths?paths={uri}&to=main", None),
            ("GET", f"/snapshot/log?paths={uri}", None),
            ("POST", "/snapshot/commit", {"message": "m", "paths": [uri]}),
            ("POST", "/snapshot/restore", {"project_dir": uri, **preview}),
            ("POST", "/privacy-configs/scan", {"uri": uri}),
            ("POST", "/content/set_tags", {"uri": uri, "tags": ["a=b"], "recursive": True}),
            ("POST", "/content/batch_set_tags", {"uris": [uri], "tags": [], "recursive": True}),
            ("POST", "/pack/export", {"uri": uri, "wait": False}),
            ("POST", "/fs/cp", {"from_uri": uri, "to_uri": uri + "2", "recursive": True}),
        ):
            result = await api(method, path, status=status, json=args)
            assert "own.md" not in json.dumps(result), path
    await api("POST", "/pack/export", json={"uri": DOCS}, status=409)
    await api("DELETE", "/acl", params={"uri": DOCS}, status=409)
    error = await api("GET", "/pack/download/" + export["task_id"], status=409)
    assert "viking://" not in json.dumps(error)
    assert await read(api, covered, view=False) == "own"
    operation = {"uri": DOCS + "/new.md", "content": "new"}
    await api("POST", "/content/batch-write", json={"root_uri": DOCS, "operations": [operation]})


async def test_an_import_picks_a_name_that_is_free_in_the_view(mixed):
    from openviking.server import mcp_endpoint

    api, create = mixed
    top = "viking://resources/"
    taken = [top + "report", top + "plain.md/inner", top + "images"]
    await create([*ROOTS, *(dict(SUBSCRIBED, To=uri) for uri in taken)], ["work"])

    async def upload(name, status=200, **options):
        files = {"file": (name, b"# ViewToken new", "text/markdown")}
        file = await api("POST", "/resources/temp_upload", files=files)
        body = {"temp_file_id": file["temp_file_id"], "wait": True, **options}
        return await api("POST", "/resources", json=body, status=status)

    assert (await upload("report.md"))["root_uri"] == top + "report_1"
    # Without splitting, the queued task picks the name.
    unsplit = await upload("plain.md", args={"parse_mode": "no_split"})
    assert unsplit["root_uri"] == top + "plain.md_1"
    assert "ViewToken new" in await read(api, unsplit["root_uri"])
    assert "Set to or parent" in (await upload("a.png", status=403))["message"]
    # A signed upload has no view header, so its token keeps the view.
    owner = (await api.manager.resolve_identity(api.keys["assistant"])).view_owner
    table = api.app.state.view_store.select((owner, "desk"), "team", "assistant")
    user, view = UserIdentifier("team", "assistant"), RequestView(table, api.manager)
    mcp_endpoint._mcp_ctx.set(RequestContext(user=user, role=Role.USER, view=view))
    link = re.search(r"\?token=(\w+)", await mcp_endpoint.add_resource(path="/tmp/report.md"))
    upload = {"params": {"token": link[1]}, "files": {"file": ("report.md", b"# Signed")}}
    response = await api.client.post(BASE + "/resources/temp_upload", **upload)
    assert response.json()["result"]["root_uri"] == top + "report_2"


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


async def test_read_and_write_use_only_visible_paths(mixed):
    api, create = mixed
    work = SHARED + "/work"
    assert await read(api, work + FILE) == "ViewToken work"
    # A summary can tell the name of the source directory.
    assert await api("GET", "/content/overview", params={"uri": work}) == ""
    record = (await api("GET", "/fs/stat", view=False, params={"uri": HOME + FILE}))["id"]
    await create([{"From": HOME, "To": DOCS}, SUBSCRIBED], ["work"])
    for hidden in (WORK + FILE, HOME + FILE, record):
        error = await read(api, hidden, status=403)
        assert error["details"]["resource"] == hidden
    # An error for a record ID does not tell which file it stands for.
    assert HOME not in json.dumps(error)
    body = {"uri": DOCS + FILE, "content": "updated", "wait": True}
    assert (await api("POST", "/content/write", json=body))["uri"] == DOCS + FILE
    await api("POST", "/content/write", json=dict(body, uri=work + FILE), status=403)
    # Deleting needs the original path, so nothing here offers more than writing.
    for path, access in ((DOCS, "write"), (DOCS + FILE, "write"), (work + FILE, "read")):
        assert (await api("GET", "/fs/stat", params={"uri": path}))["access"] == access
        await api("DELETE", "/fs", params={"uri": path}, status=403)
    assert await read(api, HOME + FILE, view=False) == "updated"


async def test_a_subscriber_gets_references_unrestored_and_runs_no_tool(users, service):
    api, create = users
    ctx = RequestContext(user=UserIdentifier("team", "work"), role=Role.USER)
    await service.privacy_configs.upsert(ctx, "credential", "db", {"password": "SECRET"})
    text = "---\nname: tool\ndescription: d\n---\n"
    text += "{{ov_privacy:work:viking://~/privacy/credential/db#/values/password}}\n"
    source, target = "viking://user/work/skills", SHARED + "/skills"
    await service.viking_fs.write_file(source + "/tool/SKILL.md", text, ctx=ctx)
    await create([{"From": source, "To": target}], ["work"])
    for options in ({}, {"with_meta": True}, {"offset": 4, "limit": 1}):
        params = {"uri": source + "/tool/SKILL.md", "raw": True, **options}
        assert "SECRET" in await api("GET", "/content/read", "work", view=False, params=params)
        params["uri"] = target + "/tool/SKILL.md"
        shown = await api("GET", "/content/read", params=params)
        assert "ov_privacy" in shown and "SECRET" not in shown
    # A Live Context file is shown as stored. Its tool never runs as the reader.
    live = "---\ntype: OpenViking Live Context\nx-openviking:\n  type: mcp\n"
    live += "  definition: viking://~/tools/server/tool.json\n---\nBODY"
    await service.viking_fs.write_file(source + "/tool/live.md", live, ctx=ctx)
    assert await read(api, target + "/tool/live.md") == live


async def test_a_summary_is_written_only_at_its_original_path(users, service):
    api, create = users
    source, moved = "viking://resources/source", "viking://resources/moved"
    await write(api, source + "/sub" + FILE, "one")
    await service.resources.wait_processed()

    async def save(uri, **kwargs):
        body = {"uri": uri, "content": "Text " + moved, "wait": True}
        return await api("POST", "/content/write", json=body, **kwargs)

    names = ("/sub/.overview.md", "/sub/.abstract.md")
    await create([{"From": source, "To": moved}])
    for name in names:
        assert source not in await read(api, moved + name)
        assert source not in json.dumps(await save(moved + name, status=403))
    # An ordinary file keeps every character.
    await save(moved + "/sub" + FILE)
    assert await read(api, source + "/sub" + FILE, view=False) == "Text " + moved
    await create([at(source)])
    for name in names:
        await save(source + name)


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
    await api("GET", "/new", status=403)
    # Sessions use the whole personal directory, writable.
    await create([dict(OWN, Access="ro")])
    await api("POST", "/sessions", json={}, status=403)
    await create([OWN])
    await api("POST", "/sessions", json={})
    # MCP checks the same declarations when a tool is called.
    table = MountTable.load({"Name": "desk", "Mounts": []}, [], "team", "assistant")
    user, view = UserIdentifier("team", "assistant"), RequestView(table, api.manager)
    _mcp_ctx.set(RequestContext(user=user, role=Role.USER, view=view))
    result = await mcp.call_tool("session_history", {})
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
        message = {"role": "user", "parts": [{"type": "image_url", "image_url": {"url": uri}}]}
        for path, body in (("", message), ("/batch", {"messages": [message]})):
            await api("POST", "/sessions/s1/messages" + path, json=body, status=status)


async def test_nested_mounts_merge_and_hide_what_they_cover(mixed, service, monkeypatch):
    api, create = mixed
    top = "viking://resources/"
    for uri in ("alpha/a.md", "vendor/own.md", "zeta/z.md"):
        await write(api, top + uri, "ViewToken own")
    vendor, work = top + "vendor", top + "vendor/work"
    await create([*ROOTS, dict(SUBSCRIBED, To=work)], ["work"])
    # Written after the view, at the path that the subscription covers.
    await write(api, work + "/late.md", "ViewToken late")
    await service.resources.wait_processed()
    metadata = {}
    for user, source, visible in (
        ("assistant", top + "alpha/a.md", top + "alpha/a.md"),
        ("work", WORK, work),
        ("work", WORK + FILE, work + FILE),
    ):
        own, body = {"user": user, "view": False}, {"uri": source, "metadata": {"by": visible}}
        await api("PATCH", "/fs/attrs/metadata", json=body, **own)
        attrs = await api("GET", "/fs/attrs", params={"uri": source}, **own)
        metadata[visible] = attrs["attrs"]["metadata"]
    files = [top + p for p in ("alpha/a.md", "vendor/own.md", f"vendor/work{FILE}", "zeta/z.md")]
    tree = [row["uri"] for row in await api("GET", "/fs/tree", params={"uri": top})]
    assert {uri for uri in tree if uri.endswith(".md") and "/." not in uri} == set(files)
    # Braces repeat and nest, also in the part of the path that only the view names.
    for pattern in ("{ven,x}{dor,y}/{work,none}/*.md", "{x,v{x,endor}}/w[!x]rk/{notes,late}.md"):
        body = {"uri": top, "pattern": pattern}
        assert (await api("POST", "/search/glob", json=body))["matches"] == [files[2]]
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
    # The metadata matches what the owner of each entry sees.
    body = {"uri": top, "extra_fields": ["metadata"]}
    for method, path, args, key, expected in (
        ("GET", "/fs/ls", {"params": dict(body, uri=vendor)}, None, {work}),
        ("GET", "/fs/tree", {"params": body}, None, set(metadata)),
        ("POST", "/search/glob", {"json": dict(body, pattern="**")}, "matches", set(metadata)),
        ("POST", "/search/grep", {"json": dict(body, pattern="View")}, "matches", {files[2]}),
        (
            "POST",
            "/search/find",
            {"json": dict(find, extra_fields=["metadata"])},
            "resources",
            {files[2]},
        ),
    ):
        rows = await api(method, path, **args)
        rows = {row["uri"]: row for row in (rows[key] if key else rows)}
        assert {uri: rows[uri]["metadata"] for uri in expected} == {
            uri: metadata[uri] for uri in expected
        }, path
    # A summary does not name what the mount covers, whichever kind of link it has.
    overview = {"params": {"uri": vendor}}
    assert "](./work)" in await api("GET", "/content/overview", view=False, **overview)
    for text in ("", f"- [o](./own.md)\n- [a\\]b](./w%6Frk): late\n- [l]({work}/late.md): late"):
        if text:
            ctx = RequestContext(user=UserIdentifier("team", "assistant"), role=Role.USER)
            await service.viking_fs.write_file(vendor + "/.overview.md", text, ctx=ctx)
        shown = [await api("GET", "/content/overview", **overview)]
        shown.append(await read(api, vendor + "/.overview.md"))
        # A file has the overview of its parent directory.
        params = {"uri": vendor + "/own.md"}
        shown.append(await api("GET", "/content/overview", params=params))
        rows = await api("GET", "/fs/ls", params={"uri": top, "extra_fields": ["overview"]})
        shown += [row["overview"] for row in rows if row["uri"] == vendor]
        assert len(shown) == 4
        for summary in shown:
            assert "](./own.md)" in summary and "late" not in summary and "rk)" not in summary
    parts = [vendor + name for name in ("/.overview.md", "/.abstract.md")]
    for uri in (top, *parts, [*parts, top + "zeta"]):
        body = {"uri": uri, "pattern": "own.md|late|vendor", "before_context": 3}
        hits = (await api("POST", "/search/grep", json=body))["matches"]
        assert not hits, uri
    params = {"uri": work + FILE}
    assert await api("GET", "/content/overview", params=params) == ""
    # A search is repeated without its limit only if the ACL denies some of its first matches.
    await service.runtime_config_manager.patch_account("team", {"acl": {"enabled": True}})
    body = {"uri": top, "pattern": "ViewToken own"}
    native = AsyncMock(wraps=service.viking_fs.grep)
    monkeypatch.setattr(service.viking_fs, "grep", native)
    for limits in ([1], [1, None]):
        whole = (await api("POST", "/search/grep", json=dict(body, node_limit=None)))["matches"]
        native.reset_mock()
        page = await api("POST", "/search/grep", json=dict(body, node_limit=1))
        assert whole and page["matches"] == whole[:1] and page["limit_reached"]
        assert [call.kwargs["node_limit"] for call in native.await_args_list] == limits
        first = whole[0]["uri"].rpartition("/")[0]
        denied = {"uri": first, "acl_mode": "restricted", "entries": []}
        await api("PUT", "/acl", "boss", view=False, json=denied)


async def test_accounts_searched_together_match_one_by_one(users, service, monkeypatch):
    """All accounts use the same path, and one that has it too is not mounted."""
    api, create = users
    queries, values = [], random.Random(1)

    def embed(self, text, is_query=False):
        queries.extend([text] if is_query else [])
        size = self.get_dimension()
        vector = [1.0] * size if is_query else values.choices(range(1, 99), k=size)
        return EmbedResult(dense_vector=vector)

    monkeypatch.setattr(type(service.viking_fs.query_embedder), "embed", embed)
    names, source = [f"team{i}" for i in range(10)], "viking://resources/pub"
    for name in [*names, "stranger"]:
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
    # Some stores search all accounts with one query, others are asked once for each.
    adapter = service.viking_fs._get_vector_store()._shared_adapter
    for combined in (True, False):
        monkeypatch.setattr(adapter, "supports_cross_account_query", combined)
        queries.clear()
        assert await find("viking://") == sorted(single, reverse=True)[:15]
        assert queries == ["ViewToken"]
    # Reading many sources stops once the page is full, and keeps their order.
    body = {"uri": SHARED, "pattern": "ViewToken", "node_limit": 9}
    hits = (await api("POST", "/search/grep", json=body))["matches"]
    assert [hit["uri"] for hit in hits] == [f"{SHARED}/{name}{FILE}" for name in names[:9]]
    await api("POST", "/search/glob", json={"uri": SHARED, "pattern": "none/{x"}, status=400)


async def test_session_search_matches_the_same_files_without_a_view(mixed, service, monkeypatch):
    api, create = mixed
    copy, work = "viking://user/assistant/resources/copy", HOME + "/work"
    # A mount in the personal resources does not affect sessions.
    await create([OWN, dict(SUBSCRIBED, To=work)], ["work"])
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
    # No search in a view can filter by tags, however the filter names the field, or ask for them.
    condition = {"op": "must", "conds": ["a=b"]}
    filters = [{"filter": dict(condition, field=name)} for name in ("search_tags", ["search_tags"])]
    for options in (*filters, {"extra_fields": ["tags"]}):
        for path in ("/search/find", "/search/search"):
            await api("POST", path, json={"query": "ViewToken", **options}, status=400)
    found, prompts, queries = view
    assert len(prompts) == 1 and queries == ["ViewToken a", "b"]
    assert found["resources"] and found["provenance"]


async def test_tasks_need_their_target_in_place(users, service):
    api, create = users
    project, other = "viking://resources/project", "viking://resources/other"
    for uri in (project, other):
        await write(api, uri + FILE, "one")
    await service.resources.wait_processed()
    ids, owner = [], {"account_id": "team", "user_id": "assistant"}
    for kind, uri, meta in (
        ("add_resource", project + "/a", {"parent": other}),
        ("compile", other, {"request": {"from": [other], "to": project + "/a"}}),
        ("pack_import", other, {"parent": project}),
        ("add_skill", None, None),
    ):
        ids.append((await get_task_tracker().create(kind, uri, meta=meta, **owner)).task_id)
    watch = await service.watch_manager.create_task("https://a.test/a.md", to_uri=other, **owner)
    # Only the whole workspace covers a task without a target.
    moved = {"From": project, "To": DOCS}
    for mounts, count in (([moved, at(other)], 0), ([at(project, Access="ro")], 3), (ROOTS, 4)):
        await create(mounts)
        # The writes above have tasks too.
        listed = {task["task_id"] for task in await api("GET", "/tasks")}
        assert listed & set(ids) == set(ids[:count])
        for place, task_id in enumerate(ids):
            await api("GET", "/tasks/" + task_id, status=200 if place < count else 403)
    # Cancelling needs write access. An error for a record does not tell its path.
    await create([at(project, Access="ro")])
    for method, path in (("POST", f"/tasks/{ids[0]}/cancel"), ("GET", "/watches/" + watch.task_id)):
        assert "viking://" not in json.dumps(await api(method, path, status=403))
    # A cleanup needs every directory that it scans.
    args = {"older_than": "3650d", "target": "all", "scope": "user"}
    for mounts, status in (([OWN], 403), (ROOTS, 202)):
        await create(mounts)
        body = {"task_type": "directory_expire", "args": args}
        await api("POST", "/tasks/emit", json=body, status=status)
