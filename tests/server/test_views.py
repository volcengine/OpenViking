# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""View behavior at the HTTP and MCP boundaries."""

import asyncio
import base64
import hashlib
import io
import json
import re
import secrets
import sqlite3
import zipfile
from contextlib import asynccontextmanager
from contextvars import copy_context
from functools import partial
from itertools import product
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
import pytest_asyncio
from fastapi import Depends
from fastapi.routing import APIRoute

from openviking.core.namespace_constants import SYSTEM_CONTEXT_QUOTAS_URI
from openviking.models.embedder.base import EmbedResult
from openviking.models.rerank import RerankClient
from openviking.observability.usage_audit.runtime import (
    init_usage_audit_from_server_config,
    shutdown_usage_audit,
)
from openviking.retrieve.context_assembler.quota_config import invalidate_retrieval_quota_config
from openviking.server.app import create_app
from openviking.server.auth import get_request_context
from openviking.server.auth.plugins import ApiKeyAuthPlugin, DevAuthPlugin, TrustedAuthPlugin
from openviking.server.config import ServerConfig
from openviking.server.dependencies import set_service
from openviking.server.identity import RequestContext, Role
from openviking.server.temp_upload_store import TempUploadStore
from openviking.server.upload_token_store import upload_token_store
from openviking.service.compile.service import CompileAPIClient
from openviking.service.compile.targets import new_record, new_run
from openviking.service.task.handlers.directory_expire.message import DirectoryTaskMessage
from openviking.service.task.handlers.directory_expire.processor import DirectoryTaskProcessor
from openviking.service.task.handlers.directory_expire.targets import directory_task_roots
from openviking.service.task.tracker import get_task_tracker
from openviking.service.view.management import capture_owner
from openviking.service.view.model import RequestView
from openviking.storage.queuefs import QueueManager, get_queue_manager
from openviking.storage.vectordb_adapters.base import CollectionAdapter
from openviking.storage.vectordb_adapters.opengauss.sql import _build_where_clause
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config.retrieval_config import RetrievalConfig
from openviking_cli.utils.config.vlm_config import VLMConfig
from openviking_cli.utils.uri import VikingURI
from tests.utils.ovpack import build_ovpack_bytes

pytestmark = pytest.mark.asyncio
BASE = "/api/v1"
SELECT = {"X-OpenViking-View": "desk"}
HOME = "viking://user/assistant/resources/personal"
DOCS = "viking://resources/docs"
SHARED = "viking://resources/shared"
FILE = "/notes.md"


def at(uri, **fields):
    """Mount a directory at its original path."""
    return {"From": uri, "To": uri, **fields}


SKILLS = {"op": "must", "field": "context_type", "conds": ["skill"]}
OWN = at("viking://user")
ROOTS = [at("viking://" + name) for name in ("user", "agent", "resources", "system", "buckets")]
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
    service.pack_tasks.upload_store = TempUploadStore.build(config)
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
            api.app = app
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


async def remove_user(api, user):
    await api.manager.begin_deletion(
        "team", user, task_id="gone", owner_account_id="team", owner_user_id="boss"
    )
    assert await api.manager.finish_deletion("team", user, "gone")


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
    assert old["Mounts"][0] == dict(OWN, Access="inherit", Account="team")
    assert await api("GET", "/views", user="shop", view=False) == []
    error = await api("GET", "/fs/ls", params={"uri": "viking://"}, user="work", status=404)
    assert error["message"] == "View not found: desk"
    # A repeated header uses its first value, like the other identity headers.
    repeated = [("X-API-Key", api.keys["assistant"]), *SELECT.items(), ("X-OpenViking-View", "x")]
    response = await api.client.get(BASE + "/views/desk", headers=repeated)
    assert response.status_code == 200, response.text
    response = await api.client.get(BASE + "/fs/ls", params={"uri": "viking://"}, headers=repeated)
    assert response.json()["result"] == await api("GET", "/fs/ls", params={"uri": "viking://"})
    for invalid in [
        [at(HOME + FILE)],
        [at(HOME, unsupported=True)],
        [OWN, at(HOME)],
        [at(HOME), OWN],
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


async def test_mount_rules_name_the_mount_and_field(mixed):
    api, create = mixed
    api.keys["remote"] = await api.manager.create_account("external", "owner")
    sources = ["work", "remote"]
    work = at(EXTERNAL[0]["From"])
    remote = at("viking://resources", Account="external")
    mine = "viking://user/assistant/resources/"
    for mount, field, status in [
        ({"To": DOCS}, "From", 400),
        (at(""), "From", 400),
        (at(None), "From", 400),
        ({"From": HOME}, "To", 400),
        ({"From": HOME, "To": None}, "To", 400),
        (at(HOME, Access=None), "Access", 400),
        ({"From": "viking://", "To": DOCS}, "To", 400),
        ({"From": HOME, "To": "viking://"}, "To", 400),
        (at("viking://", Account="external"), "Account", 400),
        (at("viking://"), "To", 400),
        ({"From": HOME, "To": "viking://docs"}, "To", 400),
        ({"From": "viking://user/assistant/memories", "To": DOCS}, "To", 400),
        ({"From": HOME, "To": "viking://user/work/resources/x"}, "To", 400),
        (work, "To", 400),
        (dict(work, To="viking://user/work/resources/x"), "To", 400),
        (dict(work, To=HOME), "To", 400),
        (dict(work, To=DOCS, Access="inherit"), "Access", 400),
        (dict(work, To=DOCS, Access="rw"), "Access", 400),
        (remote, "To", 400),
        (dict(remote, From="viking://agent/skills", To=DOCS), "From", 403),
    ]:
        error = await create([OWN, mount], sources, status=status)
        assert error["message"].startswith(f"Mounts[1].{field}: "), error
    # Account set to null means the same as leaving it out.
    assert await create([dict(OWN, Account=None)]) == await create([OWN])

    # The source account decides who owns a directory, even when both paths look alike.
    await api("POST", "/fs/mkdir", "remote", view=False, json={"uri": "viking://resources/sdk"})
    same = at("viking://resources/sdk", Account="external")
    saved = await create([OWN, same, dict(work, To=mine + "work")], sources)
    assert [m["Access"] for m in saved["Mounts"]] == ["inherit", "ro", "ro"]
    assert saved["Mounts"][1]["To"] == "viking://resources/sdk"
    path = mine + "work" + FILE
    assert await api("GET", "/content/read", params={"uri": path}) == "ViewToken work"
    await api("POST", "/content/write", json={"uri": path, "content": "bad"}, status=403)

    # The stored definition is the only format, and a restart reads it as is.
    api.state.view_store.close()
    with sqlite3.connect(api.state.view_store.path) as db:
        row = db.execute("SELECT * FROM ov_workspace_views").fetchone()
    assert json.loads(row[4]) == saved == await api("GET", "/views/desk", view=False)
    assert {g["user"] for g in json.loads(row[5])} == {"work", "owner"} and row[6]
    assert await api("GET", "/content/read", params={"uri": path}) == "ViewToken work"
    assert await create(saved["Mounts"], sources) == saved


async def test_source_identity_outlives_its_key(mixed):
    api, create = mixed
    read = {"params": {"uri": SHARED + "/work" + FILE}}
    await api.manager.regenerate_key("team", "work")
    assert await api("GET", "/content/read", **read) == "ViewToken work"
    await remove_user(api, "work")
    await api("GET", "/content/read", status=403, **read)
    await api.manager.register_user("team", "work")
    await api("GET", "/content/read", status=403, **read)


async def test_a_request_never_reaches_a_recreated_owner(users, monkeypatch):
    api, create = users
    await create([OWN])

    async def replaced(request, identity):
        """Delete and recreate the user after authentication, with a view of the same name."""
        await capture_owner(request, identity)
        monkeypatch.setattr("openviking.server.auth.capture_owner", capture_owner)
        await remove_user(api, "assistant")
        api.keys["next"] = await api.manager.register_user("team", "assistant")
        body = {"view": {"Name": "desk", "Mounts": [at(DOCS)]}, "source_keys": []}
        await api("POST", "/views", "next", view=False, json=body)

    await write(api, DOCS + FILE, "docs")
    body = {"view": {"Name": "desk", "Mounts": [OWN]}, "source_keys": []}
    for method, path, options in [
        ("GET", "/views", {}),
        ("GET", "/views/desk", {}),
        ("DELETE", "/views/desk", {}),
        ("POST", "/views", {"json": body}),
        ("GET", "/fs/ls", {"params": {"uri": DOCS}, "view": True}),
    ]:
        monkeypatch.setattr("openviking.server.auth.capture_owner", replaced)
        error = await api(method, path, status=403, **{"view": False, **options})
        assert error["message"] == "View owner unavailable"
        api.keys["assistant"] = api.keys["next"]
        kept = await api("GET", "/views/desk", view=False)
        assert [mount["From"] for mount in kept["Mounts"]] == [DOCS]


async def test_non_sqlite(client):
    assert (await client.get(BASE + "/views")).status_code == 400
    response = await client.get(BASE + "/fs/ls", params={"uri": "viking://"}, headers=SELECT)
    assert response.status_code == 400


async def test_views_require_authentication(service, tmp_path):
    set_service(service)
    body = {"view": {"Name": "desk", "Mounts": [at("viking://resources")]}}
    identity = {"X-OpenViking-Account": "default", "X-OpenViking-User": "default"}
    for mode, plugin, status in (
        ("dev", DevAuthPlugin(), 400),
        ("trusted", TrustedAuthPlugin(), 200),
    ):
        store = {"provider": "sqlite", "params": {"path": str(tmp_path / f"{mode}.db")}}
        key = secrets.token_hex(20) if mode == "trusted" else None
        config = ServerConfig(auth_mode=mode, root_api_key=key, account_store=store)
        caller = {**identity, **({"X-API-Key": key} if key else {})}
        app = create_app(config=config, service=service)
        await plugin.initialize(app, service, config)
        app.state.auth_plugin = plugin
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            if mode == "trusted":
                await app.state.api_key_manager.register_user("default", "default")
            created = await client.post(BASE + "/views", json=body, headers=caller)
            read = {"params": {"uri": "viking://"}, "headers": {**caller, **SELECT}}
            listed = await client.get(BASE + "/fs/ls", **read)
        assert (created.status_code, listed.status_code) == (status, status), created.text
        if status == 400:
            assert "authentication" in created.json()["error"]["message"]
        if hasattr(app.state, "view_store"):
            app.state.view_store.close()
        await plugin.shutdown()


async def test_read_and_write_use_only_visible_paths(mixed):
    api, create = mixed
    work = SHARED + "/work"
    assert await api("GET", "/content/read", params={"uri": work + FILE}) == "ViewToken work"
    assert (await api("GET", "/fs/stat", params={"uri": work + FILE}))["uri"] == work + FILE
    assert await api("GET", "/content/overview", params={"uri": work}) == ""
    records = {}
    for user, uri in (("assistant", HOME + FILE), ("work", EXTERNAL[0]["From"] + FILE)):
        stat = await api("GET", "/fs/stat", user, view=False, params={"uri": uri})
        records[uri] = stat["id"]
    await create([{"From": HOME, "To": DOCS, "Access": "rw"}])
    # An error for a record ID does not tell which file it stands for.
    for uri, record in records.items():
        for path in ("/fs/stat", "/content/read"):
            error = await api("GET", path, status=403, params={"uri": record})
            assert error["details"]["resource"] == record and uri not in json.dumps(error)
    await api("GET", "/content/read", status=403, params={"uri": HOME + FILE})
    result = await api(
        "POST",
        "/content/write",
        json={"uri": DOCS + FILE, "mode": "replace", "content": "updated", "wait": True},
    )
    assert result["uri"] == DOCS + FILE
    assert await api("GET", "/content/read", view=False, params={"uri": HOME + FILE}) == "updated"


async def test_root_mount_equals_every_top_level_directory(users, service, monkeypatch):
    api, create = users
    root = "viking://"
    await write(api, HOME + FILE, "one")
    await write(api, EXTERNAL[0]["From"] + FILE, "published", "work")
    await service.resources.wait_processed()
    await create([])
    stored = api.state.view_store

    async def table():
        stored.close()  # A restart loads the stored definition.
        owner = (await api.manager.view_sources([("team", "assistant")]))["team", "assistant"][2]
        return stored.select((owner, "desk"), "team", "assistant")

    for extra in ([], [EXTERNAL[0]]):
        for access in ("inherit", "ro"):
            results = []
            for mounts in ([at(root, Access=access)], [dict(r, Access=access) for r in ROOTS]):
                saved = await create([*mounts, *extra], ["work"] if extra else ())
                assert await api("GET", "/views/desk", view=False) == saved
                assert saved["Mounts"][0]["From"] == mounts[0]["From"]
                loaded = await table()
                shown = await api("GET", "/fs/tree", params={"uri": root, "level_limit": 9})
                results.append((loaded.mounts, loaded.children, shown))
            assert dict(results[0][0]) == dict(results[1][0])
            assert results[0][1:] == results[1][1:]
    # Every directory is checked for rw, and errors count the entries of the definition.
    for extra, message in (
        (
            [at("viking://resources")],
            "Mounts[1].To: viking://resources is already used by Mounts[0]",
        ),
        ([OWN, at("viking://agent")], "Mounts[1].To: viking://user is already used by Mounts[0]"),
    ):
        assert (await create([at(root), *extra], status=400))["message"] == message
    listed = await create([dict(r, Access="rw") for r in ROOTS], status=403)
    error = await create([at(root, Access="rw")], status=403)
    assert (
        error["message"].startswith("Mounts[0].Access: ") and listed["details"]["field"] == "Access"
    )
    # A stored view gains the top-level directories that are added later.
    await create([at(root), EXTERNAL[0]], ["work"])
    monkeypatch.setattr(VikingURI, "PUBLIC_SCOPES", VikingURI.PUBLIC_SCOPES | {"library"})
    assert root + "library" in (await table()).mounts
    await create([at(root)])
    assert RequestView(await table(), None).whole


async def test_a_mount_elsewhere_has_no_summary_of_its_own(users, service, monkeypatch):
    """The model writes the directory's name into its summary, so a renamed one stays empty."""
    api, create = users
    secret = "The secretname directory"
    monkeypatch.setattr(VLMConfig, "get_completion_async", AsyncMock(return_value=secret))
    monkeypatch.setattr(service.viking_fs, "retrieval_config", RetrievalConfig(enable_intent=True))
    api.keys["remote"] = await api.manager.create_account("external", "owner")
    mine, work, far = (
        "viking://resources/secretname",
        EXTERNAL[0]["From"],
        "viking://resources/faraway",
    )
    for source, user in ((mine, "assistant"), (work, "work"), (far, "remote")):
        await write(api, source + "/sub/deep.md", "ViewToken secretname", user)
        await write(api, source + FILE, "ViewToken secretname", user)
    await write(api, HOME + "/sub/deep.md", "ViewToken secretname")
    await service.resources.wait_processed()
    places = {DOCS: mine, SHARED + "/work": work, SHARED + "/far": far}
    mounts = [{"From": mine, "To": DOCS}, EXTERNAL[0]]
    mounts.append({"From": far, "To": SHARED + "/far", "Account": "external"})
    await create([at(HOME), *mounts], ["work", "remote"])
    files = ("/.abstract.md", "/.overview.md")

    async def raw(path, **params):
        headers = {"X-API-Key": api.keys["assistant"], **SELECT}
        return (await api.client.get(BASE + path, params=params, headers=headers)).content

    async with mcp_tools(api) as tool:
        for place, blank in [(p, True) for p in places] + [(HOME, False)]:
            parent = place.rpartition("/")[0]
            for where, empty in ((place, blank), (place + "/sub", False)):
                for name in ("abstract", "overview"):
                    text = await api("GET", "/content/" + name, params={"uri": where})
                    assert (text == "") if empty else (secret in text), (where, name)
                for file in files:
                    uri = where + file
                    text = await api("GET", "/content/read", params={"uri": uri})
                    paged = await api("GET", "/content/read", params={"uri": uri, "limit": 3})
                    data = await raw("/content/download", uri=uri)
                    if empty:
                        assert (text, paged, data) == ("", "", b"")
                    else:
                        assert secret in text and paged and secret.encode() in data
                    assert (secret in await tool("read", uris=uri)) != empty
                    query = {"uri": uri, "pattern": "secretname"}
                    found = await api("POST", "/search/grep", json=query)
                    assert bool(found["matches"]) != empty
                    assert found["count"] == found["match_count"] == len(found["matches"])
                listed = where.rpartition("/")[0]
                for path in ("/fs/ls", "/fs/tree"):
                    params = {"uri": listed, "output": "agent", "include_overview": True}
                    params.update({"include_abstract": True, "abs_limit": 999})
                    rows = {row["uri"]: row for row in await api("GET", path, params=params)}
                    row = rows[where]
                    assert (secret in str(row.get("abstract"))) != empty, (path, row)
                    assert (secret in str(row.get("overview"))) != empty, (path, row)
            for file in files:
                query = {"uri": place, "pattern": "secretname", "node_limit": 50}
                found = await api("POST", "/search/grep", json=query)
                assert any(m["uri"] == place + "/sub/deep.md" for m in found["matches"])
                assert not blank or place + file not in {m["uri"] for m in found["matches"]}
            text = await tool("list", uri=parent)
            assert text.count(secret) == (0 if blank else 1), text

        # The summary files of a subdirectory name its path in the view, never its source.
        for (place, source), file in product(places.items(), files):
            uri, sub = place + "/sub" + file, place + "/sub"
            options = [{}, {"with_meta": True}, {"offset": 1, "limit": 2}]
            texts = [await api("GET", "/content/read", params={"uri": uri, **o}) for o in options]
            lines = texts[0].splitlines()
            assert lines[1] == f"directory: {sub}/" and secret in texts[0]
            assert texts[1] == texts[0] and texts[2].splitlines() == lines[1:3]
            data = (await raw("/content/download", uri=uri)).decode()
            assert data == texts[0]
            texts += [data, await tool("read", uris=uri)]
            assert file == files[0] or f"]({sub}/deep.md)" in data
            for pattern in ("^directory:", "secretname", "deep.md"):
                query = {"uri": uri, "pattern": pattern, "before_context": 1, "after_context": 1}
                found = (await api("POST", "/search/grep", json=query))["matches"]
                assert found or (file, pattern) == (files[0], "deep.md")
                for match in found:
                    around = [match, *match["before_context"], *match["after_context"]]
                    assert all(part["content"] == lines[part["line"] - 1] for part in around)
                texts += [json.dumps(found), await tool("grep", uri=uri, pattern=pattern)]
            texts.append(await api("GET", "/content/" + file[2:-3], params={"uri": sub}))
            body = {"query": "ViewToken", "target_uri": sub, "read_content": True, "level": [0, 1]}
            found = await api("POST", "/search/find", json={**body, "score_threshold": -1})
            assert found["resources"]
            for text in (*texts, json.dumps(found)):
                assert source not in text, text

        # Rerank still reads every summary. Only the returned text is empty.
        documents, prompts = [], []

        class Rerank:
            def rerank_batch(self, query, texts):
                documents.extend(texts)
                return [0.9] * len(texts)

        async def complete(prompt):
            prompts.append(prompt)
            return json.dumps({"reasoning": "", "queries": []})

        planner = SimpleNamespace(get_completion_async=complete)
        resolver = service.viking_fs._vlm_resolver
        monkeypatch.setattr(resolver, "get_query_planner", AsyncMock(return_value=planner))
        config = SimpleNamespace(is_available=lambda: True, threshold=0.0, max_input_tokens=0)
        monkeypatch.setattr(service.viking_fs, "rerank_config", config)
        monkeypatch.setattr(RerankClient, "from_config", staticmethod(lambda _: Rerank()))
        session = (await api("POST", "/sessions", view=False, json={}))["session_id"]
        message = {"role": "user", "content": "hello"}
        await api("POST", f"/sessions/{session}/messages", view=False, json=message)
        for method, level in product(("find", "search"), (0, 1, 2)):
            body = {"query": "ViewToken", "target_uri": [*places, HOME], "level": [level]}
            body.update(read_content=True, score_threshold=-1, limit=100)
            documents.clear()
            hits = (await api("POST", "/search/" + method, json=body))["resources"]
            own = {place + files[level] for place in places} if level < 2 else set()
            assert own <= {hit["uri"] for hit in hits} and len(hits) > len(own)
            for hit in hits:
                assert (not hit["abstract"]) == (hit["uri"] in own), hit
                assert hit["uri"] not in own or not hit.get("content"), hit
            assert method == "find" or (len(documents) == len(hits) and all(documents))
        for name in ("find", "search"):
            text = await tool(name, query="ViewToken", target_uri=DOCS, level=[0, 1], min_score=0)
            assert text.count("(no abstract)") == 1 and secret in text and mine not in text
        await create([OWN, *mounts], ["work", "remote"])
        body = {"query": "ViewToken", "session_id": session, "context_type": "resource"}
        for target, named in ((DOCS, False), (DOCS + "/sub", True)):
            await api("POST", "/search/search", json={**body, "target_uri": target})
            assert (secret in prompts[-1]) == named

        # Recall may rerank too. It drops the empty overview and keeps the address.
        recall = RetrievalConfig(apply_rerank_to_context=True)
        monkeypatch.setattr(service.viking_fs, "retrieval_config", recall)
        documents.clear()
        body = {"query": "ViewToken", "mode": "context", "max_tokens": 20000, "limit": 100}
        data = await api("POST", "/search/search", json={**body, "score_threshold": 0})
        assert documents and all(documents)
        for entry in data["entries"]:
            if entry["uri"].removesuffix(files[0]).removesuffix(files[1]) in places:
                assert secret not in json.dumps(entry)


async def test_native_operations_distinguish_aliases_from_invalid_paths(mixed):
    api, create = mixed
    await create([OWN, {"From": HOME, "To": DOCS, "Access": "rw"}, EXTERNAL[0]], ["work"])
    alias = DOCS + FILE
    native = HOME + FILE
    for path in (DOCS, alias, SHARED, SHARED + "/work/missing.md"):
        error = await api("DELETE", "/fs", params={"uri": path}, status=403)
        assert error["code"] == "PERMISSION_DENIED"
        assert error["details"]["resource"] == path

    await api("DELETE", "/resources", params={"uri": alias}, status=403)
    await api("POST", "/fs/mkdir", json={"uri": DOCS + "/new"}, status=403)
    for operation in ("cp", "mv"):
        for source, target in ((alias, native), (native, alias)):
            body = {"from_uri": source, "to_uri": target}
            error = await api("POST", "/fs/" + operation, json=body, status=403)
            assert error["details"]["resource"] == alias

    for uri in ("viking://docs/a", "viking://temp/a", DOCS + "/../a", HOME + "/../a"):
        error = await api("DELETE", "/fs", params={"uri": uri}, status=400)
        assert error["code"] == "INVALID_URI"
    assert await api("GET", "/content/read", params={"uri": alias}) == "ViewToken assistant"


async def test_scoped_mutations(mixed):
    api, create = mixed
    await create([at(HOME)])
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


async def test_acl_needs_the_original_path(users, service, monkeypatch):
    api, create = users
    source = "viking://resources/source"
    await write(api, source + FILE, "one")
    monkeypatch.setattr(service.viking_fs.acl_manager, "is_enabled", AsyncMock(return_value=True))
    before = await api("GET", "/acl", view=False, params={"uri": source + FILE})
    acl = {
        "acl_mode": "restricted",
        "entries": [{"principal": "user:assistant", "level": "manage"}],
    }
    await create([{"From": source, "To": DOCS}])
    body = {"uri": DOCS + FILE, "content": "two", "mode": "replace", "wait": True}
    error = await api("POST", "/content/write", json={**body, "acl": acl}, status=403)
    assert error == await api("PUT", "/acl", json={"uri": DOCS + FILE, **acl}, status=403)
    assert error["message"] == f"{DOCS} was moved. Mount it at its original path"
    async with mcp_tools(api) as tool:
        options = {"content": "two", "mode": "replace", "acl": acl}
        await tool("write", uri=DOCS + FILE, error_code="PERMISSION_DENIED", **options)
    assert await api("GET", "/content/read", params={"uri": DOCS + FILE}) == "one"
    assert await api("GET", "/acl", view=False, params={"uri": source + FILE}) == before
    # Only the ACL is limited. Content and tags can still be written there.
    await api("POST", "/content/write", json={**body, "tags": ["k=v"]})
    # Reading an ACL works on a read-only mount. Changing it does not.
    await create([at(source, Access="ro")])
    assert await api("GET", "/acl", params={"uri": source + FILE}) == before
    await api("PUT", "/acl", json={"uri": source + FILE, **acl}, status=403)
    await create([at(source)])
    await api("POST", "/content/write", json={**body, "uri": source + FILE, "acl": acl})
    changed = await api("GET", "/acl", params={"uri": source + FILE})
    assert changed["acl_mode"] == "restricted"


async def test_nested_summary_and_batch_writes_respect_mounts(nested, service):
    api, _, _ = nested
    top = "viking://resources"
    ctx = RequestContext(user=UserIdentifier("team", "boss"), role=Role.ADMIN)
    links = "".join(f"- [x]({top}/{p})\n" for p in ("alpha/a.md", "sdk/hidden.md"))
    text = f"# Top\n\nSee {top}/sdk/hidden.md\n\n## Directory navigation\n{links}"
    await service.viking_fs.write_file(top + "/.overview.md", text, ctx=ctx)
    shown = text.replace(f"- [x]({top}/sdk/hidden.md)\n", "")
    query = {"params": {"uri": top}}
    assert await api("GET", "/content/overview", **query) == shown
    assert await api("GET", "/content/read", params={"uri": top + "/.overview.md"}) == shown
    assert await api("GET", "/content/overview", view=False, **query) == text
    operations = [
        {"uri": top + "/alpha/new.md", "content": "new", "mode": "create"},
        {"uri": top + "/sdk/new.md", "content": "new", "mode": "create"},
    ]
    batch = {"root_uri": top, "operations": operations}
    await api("POST", "/content/batch-write", json=batch, status=403)
    await api("GET", "/content/read", params={"uri": top + "/alpha/new.md"}, status=404)


async def test_every_interface_declares_its_directories(users):
    from openviking.server.mcp_endpoint import mcp
    from openviking.service.view.interfaces import INTERFACES, endpoint_name

    api, create = users
    names = {"mcp." + tool.name for tool in await mcp.list_tools()}
    for route in api.app.routes:
        if isinstance(route, APIRoute) and "context" in str(route.dependant.dependencies):
            names.add(endpoint_name(route.endpoint))
    assert len(names) > 200
    assert not {
        n for n in names if n not in INTERFACES and f"{n.split('.')[0]}.*" not in INTERFACES
    }
    # A renamed or removed interface must not leave its declaration behind. These two are
    # mounted without a request context, or only with OAuth.
    unused = {n for n in INTERFACES if not n.endswith(".*")} - names
    assert unused == {
        "openviking.server.mcp_endpoint._IdentityASGIMiddleware",
        "openviking.server.oauth.router.oauth_verify",
    }

    @api.app.get(BASE + "/undeclared")
    async def undeclared(ctx: RequestContext = Depends(get_request_context)):
        return {"result": True}

    await create(ROOTS)
    assert await api("GET", "/undeclared", view=False)
    await api("GET", "/undeclared", status=403)
    called = []
    mcp.add_tool(lambda: called.append(1), name="undeclared", description="test")
    try:
        async with mcp_tools(api) as tool:
            await tool("undeclared", error_code="PERMISSION_DENIED")
    finally:
        mcp.remove_tool("undeclared")
    assert not called


async def test_message_images_come_from_the_view(users, service):
    api, create = users
    secret, own = "viking://resources/secret.png", "viking://user/assistant/resources/a.png"
    bucket = "viking://buckets/user/assistant/memory"
    ctx = RequestContext(user=UserIdentifier("team", "assistant"), role=Role.USER)
    for uri in (secret, own):
        await service.viking_fs.write_file_bytes(uri, b"\x89PNG\r\n\x1a\n" + uri.encode(), ctx=ctx)
    await create([at("viking://user/assistant")])

    async def send(uri, **kwargs):
        # The image is read without the spaces around its URL.
        for url in (uri, " " + uri, "\t" + uri + "\n"):
            for image in ({"url": url}, url):
                message = {"role": "user", "parts": [{"type": "image_url", "image_url": image}]}
                await api("POST", "/sessions/s1/messages", json=message, **kwargs)
                batch = {"messages": [message]}
                await api("POST", "/sessions/s1/messages/batch", json=batch, **kwargs)

    await send(secret, status=403)
    assert not await service.viking_fs.exists(bucket, ctx=ctx)
    await send(own)
    assert await service.viking_fs.exists(bucket, ctx=ctx)


async def test_interfaces_need_only_the_directories_they_use(users):
    api, create = users
    me = "viking://user/assistant"
    project = "viking://resources/project"
    await write(api, project + FILE, "one")
    skill = {"data": "---\nname: tidy\ndescription: tidy files\n---\n# Tidy\n", "wait": True}
    message = {"role": "user", "content": "hello"}
    commit = {"message": "m", "paths": [project]}
    everything = [root["From"] for root in ROOTS]
    compiled = {"compile_name": "none"}
    # The last value tells whether ro is enough.
    cases = [
        ("POST", "/skills", {"json": skill}, [me + "/skills"], False),
        ("GET", "/skills/tidy", {}, [me + "/skills"], True),
        ("DELETE", "/skills/tidy", {}, [me + "/skills"], False),
        ("GET", "/privacy-configs", {}, [me + "/privacy"], True),
        ("GET", "/user-settings/add-locations", {}, [me + "/settings"], True),
        ("DELETE", "/user-settings/add-locations", {}, [me + "/settings"], False),
        ("POST", "/sessions/s1/messages", {"json": message}, [me], False),
        ("GET", "/sessions/s1", {}, [me], False),
        ("POST", "/snapshot/commit", {"json": commit}, [project], False),
        ("GET", "/snapshot/log", {"params": {"paths": project}}, [project], True),
        ("GET", "/compile/configs", {}, everything, True),
        ("POST", "/search/find", {"json": {"query": "one"}}, [], True),
        ("GET", "/watches", {}, [], True),
        ("GET", "/skills", {}, [], True),
        ("GET", "/observer/queue", {}, [], True),
    ]
    for method, path, kwargs, needed, read_only in cases:
        for missing in needed:
            others = [at(uri) for uri in needed if uri != missing]
            await create(others)
            error = await api(method, path, status=403, **kwargs)
            assert missing in error["message"], (path, error)
            if not read_only:
                await create([*others, at(missing, Access="ro")])
                await api(method, path, status=403, **kwargs)
        access = {"Access": "ro"} if read_only else {}
        await create([at(uri, **access) for uri in needed])
        await api(method, path, **kwargs)
    # Only a snapshot without a path covers every top-level directory.
    await create([at(project)])
    error = await api("GET", "/snapshot/log", status=403)
    assert "viking://agent" in error["message"]
    ro_roots = [dict(root, Access="ro") for root in ROOTS]
    await create(ro_roots)
    error = await api("POST", "/compile", json=compiled, status=403)
    assert "ro" in error["message"]
    await create(ROOTS)
    for path in ("/admin/bot/capabilities", "/debug/vector/count", "/snapshot/ignore"):
        await api("GET", path, status=403)
    # A tools directory that the request names must be mounted, like in the MCP list.
    await create([])
    for path in ("/mcps", "/mcps/mounts"):
        await api("GET", path)
        await api("GET", path, params={"target_uri": "viking://agent/tools"}, status=403)


async def test_console_statistics_ignore_views(users, service, tmp_path):
    api, create = users
    await write(api, DOCS + FILE, "one")
    audit = {"enabled": True, "backend": "sqlite", "sqlite_path": str(tmp_path / "audit.db")}
    config = ServerConfig(observability={"usage_audit": audit})
    runtime = await init_usage_audit_from_server_config(config, app=api.app, service=service)
    assert runtime
    try:
        await create([])
        days = {"params": {"start_date": "2026-01-01", "end_date": "2026-01-02"}}
        for path, options in (
            ("dashboard/summary", {}),
            ("tokens", days),
            ("context-commits", days),
            ("audit", {}),
        ):
            await api("GET", "/console/" + path, status=403, **options)
        summary = await api("GET", "/console/dashboard/summary", view=False)
        assert summary["context_counts"]["files"] > 0
    finally:
        await shutdown_usage_audit(app=api.app)


async def test_traversal(mixed):
    api, _ = mixed
    shop = SHARED + "/shop" + FILE
    work = SHARED + "/work" + FILE
    result = await api("POST", "/search/grep", json={"uri": SHARED, "pattern": "ViewToken"})
    assert {hit["uri"] for hit in result["matches"]} == {shop, work}
    for pattern, expected in [
        ("**/work/**", [work]),
        ("resources/shared/{shop,work}/**", [shop, work]),
    ]:
        result = await api("POST", "/search/glob", json={"uri": "viking://", "pattern": pattern})
        assert result["matches"] == expected
    for method, pattern in (("grep", "ViewToken"), ("glob", "**/*.md")):
        once = {"uri": SHARED, "pattern": pattern}
        twice = {"uri": [SHARED, SHARED], "pattern": pattern}
        assert await api("POST", "/search/" + method, json=once) == await api(
            "POST", "/search/" + method, json=twice
        )


async def test_glob_deduplicates_before_limit_and_skips_unavailable_tail(mixed):
    api, create = mixed
    root, top = "viking://resources/src/a/x", "viking://resources/top"
    for uri in (root + FILE, root + "/a/x" + FILE):
        await write(api, uri, "hit")
    await create(
        [
            {"From": HOME, "To": top + "/a/a", "Access": "ro"},
            {"From": root, "To": top + "/a/x", "Access": "ro"},
            dict(EXTERNAL[0], To=top + "/z/x"),
        ],
        ["work"],
    )
    await remove_user(api, "work")
    query = {"uri": "viking://", "pattern": "**/x/**/notes.md", "node_limit": 2}
    result = await api("POST", "/search/glob", json=query)
    assert result["matches"] == [top + "/a/x/a/x" + FILE, top + "/a/x" + FILE]
    assert result["count"] == 2
    await api("POST", "/search/glob", json=dict(query, node_limit=3), status=403)


async def test_limited_search_stops_once_the_page_is_full(mixed, service, monkeypatch):
    api, create = mixed
    names = ("a", "b", "c", "d")
    for name in names:
        for file in ("/one.md", "/two.md"):
            await write(api, HOME + "/" + name + file, "ViewToken")
    await create([{"From": HOME + "/" + n, "To": SHARED + "/" + n} for n in names])
    for op, pattern in (("glob", "**/*.md"), ("grep", "ViewToken")):
        native, searched = getattr(service.viking_fs, op), []

        async def record(*args, native=native, searched=searched, **kwargs):
            searched.append(args)
            return await native(*args, **kwargs)

        monkeypatch.setattr(service.viking_fs, op, record)
        # Each directory has two matches: one, then two directories are searched at a time.
        for limit, directories in ((2, 1), (4, 3), (None, 4)):
            searched.clear()
            body = {"uri": SHARED, "pattern": pattern, "node_limit": limit}
            assert (await api("POST", "/search/" + op, json=body))["count"] == (limit or 8)
            assert len(searched) == directories


@pytest_asyncio.fixture
async def nested(mixed, service):
    """The default view: every root of the owner, with two subscriptions placed inside."""
    api, create = mixed
    api.keys["remote"] = await api.manager.create_account("external", "owner")
    top = "viking://resources/"
    for uri in ("alpha/a.md", "vendor/own.md", "zeta/z.md", "Mid/m.md", "file.md"):
        await write(api, top + uri, "ViewToken own " + uri)
    await write(api, top + "sdk/api.md", "ViewToken sdk", "remote")
    await service.resources.wait_processed()
    mounts = [
        *ROOTS,
        at(top + "sdk", Account="external"),
        dict(EXTERNAL[0], To=top + "vendor/work"),
    ]
    await create(mounts, ["work", "remote"])
    return api, create, mounts


async def test_nested_mounts_merge_into_one_directory(nested):
    api, create, _ = nested
    top = "viking://resources/"
    query = {"uri": top.rstrip("/"), "simple": True}
    names = ["alpha", "Mid", "sdk", "vendor", "zeta", "file.md"]
    assert await api("GET", "/fs/ls", params=query) == [top + n for n in names]
    down = dict(query, sort_by="name", sort_order="desc")
    names = ["zeta", "vendor", "sdk", "Mid", "alpha", "file.md"]
    assert await api("GET", "/fs/ls", params=down) == [top + n for n in names]

    everything = await api("GET", "/fs/tree", params=dict(query, simple=False))
    paths = [row["uri"].removeprefix(top) for row in everything]
    assert [p for p in paths if not p.split("/")[-1].startswith(".")] == [
        *("alpha", "alpha/a.md", "Mid", "Mid/m.md", "sdk", "sdk/api.md"),
        *("vendor", "vendor/work", "vendor/work/notes.md", "vendor/own.md"),
        *("zeta", "zeta/z.md", "file.md"),
    ]
    assert [row["rel_path"] for row in everything] == paths
    for size in (1, 2, 5):
        pages, offset = [], 0
        while rows := await api(
            "GET", "/fs/tree", params={"uri": query["uri"], "node_limit": size, "offset": offset}
        ):
            pages += rows
            offset += size
        assert pages == everything

    files = {top + p for p in paths if p.endswith(".md") and "." not in p.split("/")[-1][:-3]}
    glob = {"uri": query["uri"], "pattern": "**/*.md"}
    found = (await api("POST", "/search/glob", json=glob))["matches"]
    assert set(found) == files and found == sorted(found, key=lambda uri: uri.split("/"))
    limited = await api("POST", "/search/glob", json=dict(glob, node_limit=3))
    assert limited["matches"] == found[:3]
    grep = {"uri": query["uri"], "pattern": "ViewToken"}
    hits = (await api("POST", "/search/grep", json=grep))["matches"]
    assert {hit["uri"] for hit in hits} == files and len(hits) == len(files)
    find = {"query": "ViewToken", "level": [2], "score_threshold": -1, "limit": 50}
    result = await api("POST", "/search/find", json=dict(find, target_uri=query["uri"]))
    assert {hit["uri"] for hit in result["resources"]} == files


async def test_grep_and_glob_accept_several_directories(nested, service):
    api, create, mounts = nested
    top = "viking://resources/"
    await write(api, top + "alpha/b.md", "ViewToken b\nViewToken b again")
    own = [top + "zeta", top + "alpha", top + "zeta"]
    grep = {"pattern": "ViewToken"}
    listed = {"pattern": "**/*.md", "extra_fields": []}
    requests = [
        ("grep", grep),
        ("grep", {**grep, "files_with_matches": True}),
        ("grep", {**grep, "exclude_uri": top + "alpha/a.md", "before_context": 1}),
        ("glob", {"pattern": "**/*.md"}),
        ("glob", listed),
    ]

    async def run(name, body, **kwargs):
        result = await api("POST", "/search/" + name, json=body, **kwargs)
        result.pop("files_scanned", None)
        return result

    # The owner's directories give exactly the native result, whole or not, read-only or not.
    parts = [at(top + "alpha", Access="ro"), at(top + "zeta")]
    for view in (mounts, parts):
        await create(view, ["work", "remote"] if view is mounts else ())
        for name, body in requests:
            for limit in (None, 1, 2, 3, 50):
                uris = own + [top + "alpha/b.md"] * (name == "grep")
                query = {**body, "uri": uris, "node_limit": limit}
                result, native = await run(name, query), await run(name, query, view=False)
                if name == "glob" and "extra_fields" in body:
                    for entry in (*result["matches"], *native["matches"]):
                        entry.pop("access", None)
                native.pop("notice", None), result.pop("notice", None)
                assert result == native, (name, query)
    await create(mounts, ["work", "remote"])

    # Subscriptions keep the requested order. A repeated or overlapping directory adds nothing.
    uris = [top + "vendor", top + "sdk", top + "vendor/work", top + "alpha"]
    files = [top + "vendor/own.md", top + "vendor/work/notes.md", top + "sdk/api.md"]
    files += [top + "alpha/a.md", top + "alpha/b.md"]
    globbed = await run("glob", {"pattern": "**/*.md", "uri": uris})
    assert globbed == {"matches": files, "count": 5}
    found = await run("grep", {**grep, "uri": uris})
    assert list(dict.fromkeys(hit["uri"] for hit in found["matches"])) != []
    assert {hit["uri"] for hit in found["matches"]} == set(files)
    assert (found["count"], found["match_count"], bool(found.get("limit_reached"))) == (6, 6, False)
    for limit in (1, 3, 6):
        cut = await run("grep", {**grep, "uri": uris, "node_limit": limit})
        assert cut["matches"] == found["matches"][:limit] and cut["limit_reached"]
        cut = await run("glob", {"pattern": "**/*.md", "uri": uris, "node_limit": limit})
        assert cut == {"matches": files[:limit], "count": min(limit, 5)}

    # One directory outside the view rejects the request, wherever it is named.
    await create([at(top + "alpha")])
    for uris in ([top + "alpha", top + "zeta"], [top + "zeta", top + "alpha"]):
        for name, body in requests:
            await api("POST", "/search/" + name, status=403, json={**body, "uri": uris})


async def test_nested_mount_hides_what_appears_later(nested, service, monkeypatch):
    api, create, mounts = nested
    top = "viking://resources/"
    for uri in ("sdk/api.md", "sdk/late.md"):
        await write(api, top + uri, "ViewToken late")
    await service.resources.wait_processed()
    read = {"params": {"uri": top + "sdk/api.md"}}
    assert await api("GET", "/content/read", **read) == "ViewToken sdk"
    rows = await api("GET", "/fs/tree", params={"uri": top + "sdk", "simple": True})
    listed = await api("GET", "/fs/tree", params={"uri": "viking://", "node_limit": 1000})
    assert top + "sdk/late.md" not in [row["uri"] for row in [*rows, *listed]]
    for limit in (1, 50):
        body = {"uri": "viking://", "pattern": "ViewToken late", "node_limit": limit}
        assert (await api("POST", "/search/grep", json=body))["matches"] == []
        body["pattern"] = "**/late.md"
        assert (await api("POST", "/search/glob", json=body))["matches"] == []
    # Hidden paths are excluded by the query itself, so they take no result slots.
    find = {"query": "ViewToken", "level": [2], "score_threshold": -1}
    filters, compile_filter = [], CollectionAdapter._compile_filter

    def record(self, expr):
        filters.append(compile_filter(self, expr))
        return filters[-1]

    with monkeypatch.context() as patch:
        patch.setattr(CollectionAdapter, "_compile_filter", record)
        whole = await api("POST", "/search/find", json=dict(find, limit=50))
    # SQL backends must exclude both subtrees, not only the two directories themselves.
    clause = max((_build_where_clause(f)[0] for f in filters), key=len)
    assert clause.count("NOT (") == 2 and "NOT IN" not in clause
    uris = [hit["uri"] for hit in whole["resources"]]
    assert top + "sdk/api.md" in uris and top + "sdk/late.md" not in uris
    for limit in (1, 3, len(uris)):
        part = await api("POST", "/search/find", json=dict(find, limit=limit))
        assert len(part["resources"]) == limit
    error = await create(mounts, ["work", "remote"], status=400)
    assert error["message"] == f"Mounts[5].To: {top}sdk already exists. Choose another name"

    # A task is hidden by its target only, not its sources. Compile only asks for every root.
    owner = {"account_id": "team", "user_id": "assistant"}
    tracker, store = get_task_tracker(), service.compile.lifecycle.store
    tasks = []
    for source, target in (("alpha", "sdk"), ("sdk", "out")):
        request = {"from": [top + source], "to": top + target, "skill": "viking://agent/skills/a"}
        task_id = "cmp_" + secrets.token_hex(16)
        meta = {"request": request}
        tasks.append(await tracker.create("compile", task_id=task_id, meta=meta, **owner))
        if target == "sdk":
            await store.create_config("team", "assistant", "digest", new_record(request))
        await store.create_run("team", "assistant", "digest", new_run(tasks[-1]))
    hidden, shown = (task.task_id for task in tasks)
    assert [task["task_id"] for task in await api("GET", "/tasks")] == [shown]
    runs = {"params": {"compile_name": "digest"}}
    listed = (await api("GET", "/compile/runs", **runs))["runs"]
    assert {run["task_id"] for run in listed} == {hidden, shown}
    for task_id, status in ((hidden, 403), (shown, 200)):
        await api("GET", "/tasks/" + task_id, status=status)
        assert (await api("GET", "/compile/runs/" + task_id, **runs))["task_id"] == task_id
    assert (await api("GET", "/compile/config", **runs))["to"] == top + "sdk"
    names = [c["compile_name"] for c in (await api("GET", "/compile/configs"))["configs"]]
    assert names == ["digest"]
    await api("POST", f"/tasks/{hidden}/cancel", status=403)
    assert (await tracker.get(hidden, **owner)).status == "pending"

    # A retry returns the task saved for its key, with or without the view.
    skill = "viking://user/assistant/skills/digest"
    ctx = RequestContext(user=UserIdentifier("team", "assistant"), role=Role.USER)
    await service.viking_fs.write_file(skill + "/SKILL.md", "# Digest", ctx=ctx)
    service.compile.configure_local_backend("http://127.0.0.1:1", "")
    queue, sent = get_queue_manager(), []
    enqueue = queue.enqueue

    async def capture(name, payload, *args, **kwargs):
        if name != QueueManager.EXTERNAL_TASK:
            return await enqueue(name, payload, *args, **kwargs)
        sent.append(payload["task_id"])

    monkeypatch.setattr(queue, "enqueue", capture)
    monkeypatch.setitem(api.client.headers, "Idempotency-Key", "retry-after-an-update")
    config = {"compile_name": "retry", "from": [top + "sdk"], "to": top + "out", "skill": skill}
    run = {"json": {"compile_name": "retry"}}
    await api("POST", "/compile/create", view=False, json=config)
    first = (await api("POST", "/compile", view=False, status=202, **run))["task_id"]
    config = {**config, "from": [top + "alpha"], "auto_update": False}
    await api("POST", "/compile/config/update", view=False, json=config)
    await api("GET", "/compile/config", params={"compile_name": "retry"})
    assert (await api("POST", "/compile", status=202, **run))["task_id"] == first
    saved = await api("GET", "/compile/submissions/retry-after-an-update")
    assert saved["task_id"] == first and set(sent) == {first}
    await tracker.start(first, **owner)
    await tracker.complete(first, {}, **owner)
    for view in (True, False):
        again = await api("POST", "/compile", view=view, status=202, **run)
        assert again["task_id"] == first and set(sent) == {first}

    # GLOBAL may not stat viking://user, but can mount every root and run Compile for an owner.
    body = {"user_id": "runner", "role": "global"}
    user = await api("POST", "/admin/accounts/team/users", "root", view=False, json=body)
    api.keys["runner"] = user["user_key"]
    ctx = RequestContext(user=UserIdentifier("team", "runner"), role=Role.USER)
    skill = "viking://user/runner/skills/digest"
    await service.viking_fs.write_file(skill + "/SKILL.md", "# Digest", ctx=ctx)
    views = {"user": "runner", "view": False}
    body = {"view": {"Name": "desk", "Mounts": [dict(OWN, Access="rw")]}}
    error = await api("POST", "/views", status=403, json=body, **views)
    assert error["message"].startswith("Mounts[0].Access: ")
    await api("POST", "/views", json={"view": {"Name": "desk", "Mounts": ROOTS}}, **views)
    monkeypatch.setitem(api.client.headers, "Idempotency-Key", "run-for-another-owner")
    run = {"compile_name": "delegated", "args": {"owner_user_id": "assistant"}}
    config = {**run, "from": [top + "alpha"], "to": top + "out", "skill": skill}
    await api("POST", "/compile/create", "runner", json=config)
    ids = [
        (await api("POST", "/compile", "runner", status=202, json=run))["task_id"] for _ in range(2)
    ]
    assert ids[0] == ids[1] != first
    assert (await tracker.get(ids[0], **owner)).status == "pending"

    # A single-file export reads the owner's directory, including what the view hides.
    for readonly in (False, True):
        if readonly:
            await create([at(top, Access="ro")])
        body = {"uri": top.rstrip("/"), "wait": True}
        response = await api.client.post(
            BASE + "/pack/export", json=body, headers={"X-API-Key": api.keys["assistant"], **SELECT}
        )
        names = zipfile.ZipFile(io.BytesIO(response.content)).namelist()
        assert any(name.endswith("/late.md") for name in names)


async def test_compile_uses_the_owners_directories_under_subscriptions(
    nested, service, monkeypatch
):
    api, _, _ = nested
    top = "viking://resources/"
    source, output = top + "sdk", top + "vendor/work"
    await write(api, source + "/api.md", "own sdk")
    ctx = RequestContext(user=UserIdentifier("team", "assistant"), role=Role.USER)
    skill = "viking://user/assistant/skills/digest"
    await service.viking_fs.write_file(skill + "/SKILL.md", "# Digest", ctx=ctx)
    service.compile.configure_local_backend("http://127.0.0.1:1", "")
    read = []

    async def runtime(self, method, path, *, headers, json):
        """Call back with the forwarded headers, as the Runtime does."""
        if path == "/runtime/v1/tasks":
            paths = json["payload"]
            query = {"params": {"uri": paths["from"][0] + "/api.md"}, "headers": headers}
            read.append((await api.client.get(BASE + "/content/read", **query)).json()["result"])
            page = {"uri": paths["to"] + "/page.md", "mode": "create", "content": "compiled"}
            async with asyncio.timeout(20):
                # Tagging can still hold the new target.
                write_page = partial(api.client.post, BASE + "/content/write", headers=headers)
                while (response := await write_page(json=page)).status_code == 409:
                    await asyncio.sleep(0.1)
            assert response.status_code == 200, response.text
            return {"session_id": "runtime"}
        return {"status": "completed", "stage": "completed"}

    async def skip(*args, **kwargs):
        pass

    monkeypatch.setattr(CompileAPIClient, "_request", runtime)
    monkeypatch.setattr(type(service.compile), "poll_interval_seconds", 0.05)
    queue = get_queue_manager()
    enqueue = queue.enqueue
    monkeypatch.setattr(
        queue,
        "enqueue",
        lambda name, *a, **kw: (skip if name == queue.EXTERNAL_TASK else enqueue)(name, *a, **kw),
    )
    # The owner has no directory of their own here, so the subscription must not stand in for it.
    body = {"from": [output], "to": top + "out", "skill": skill}
    await api("POST", "/compile", status=404, json=body)
    body = {"from": [source], "to": output, "skill": skill}
    task = await api("POST", "/compile", status=202, json=body)
    async with asyncio.timeout(30):
        # The queue delivers a busy task again.
        execute = service._external_task_service.execute
        while not await execute(task["task_id"], "team", "assistant"):
            await asyncio.sleep(0.1)
    owner = {"account_id": "team", "user_id": "assistant"}
    assert (await get_task_tracker().get(task["task_id"], **owner)).status == "completed"
    assert read == ["own sdk"]
    page = {"params": {"uri": output + "/page.md"}}
    assert await api("GET", "/content/read", view=False, **page) == "compiled"
    await api("GET", "/content/read", status=404, **page)
    page = {"params": {"uri": EXTERNAL[0]["From"] + "/page.md"}}
    await api("GET", "/content/read", "work", view=False, status=404, **page)
    # The view still shows the subscriptions.
    for path, content in ((source + "/api.md", "sdk"), (output + FILE, "work")):
        assert await api("GET", "/content/read", params={"uri": path}) == "ViewToken " + content


async def test_native_operations_leave_nested_mounts_alone(nested, service):
    api, _, _ = nested
    top = "viking://resources/"
    for path in ("sdk", "sdk/new", "vendor/work/new"):
        await api("POST", "/fs/mkdir", json={"uri": top + path}, status=403)
    body = {"from_uri": top + "vendor", "to_uri": top + "moved"}
    await api("POST", "/fs/mv", json=body)
    assert await api("GET", "/fs/ls", params={"uri": top + "moved", "simple": True}) == [
        top + "moved/own.md"
    ]
    await api("DELETE", "/fs", params={"uri": top + "moved", "recursive": True})
    work = {"params": {"uri": top + "vendor/work" + FILE}}
    assert await api("GET", "/content/read", **work) == "ViewToken work"
    assert (await api("GET", "/fs/stat", params={"uri": top + "vendor"}))["isDir"]

    # vendor now exists only as the parent of a mount. A file created there stays hidden.
    ctx = RequestContext(user=UserIdentifier("team", "assistant"), role=Role.USER)
    await service.viking_fs.write_file(top + "vendor", "late", ctx=ctx)
    inside = [top + "vendor/work", top + "vendor/work" + FILE]
    for order in ({}, {"sort_by": "mtime"}, {"sort_by": "name", "sort_order": "desc"}):
        query = {"uri": top + "vendor", "simple": True, **order}
        assert await api("GET", "/fs/ls", params=query) == inside[:1]
        for uri, expected in ((query["uri"], inside), (top[:-1], [query["uri"], *inside])):
            rows = await api("GET", "/fs/tree", params={**query, "uri": uri})
            found = [row["uri"] for row in rows if row["uri"].startswith(top + "vendor")]
            assert [uri for uri in found if "/." not in uri] == expected


async def test_listing_pages_slice_the_merged_directory(mixed):
    api, _ = mixed
    params = {"uri": SHARED, "simple": True}
    whole = await api("GET", "/fs/ls", params=params)
    assert whole == [SHARED + "/shop", SHARED + "/work"]
    page = await api("GET", "/fs/ls", params=dict(params, node_limit=-1, offset=1))
    assert page == whole[1:]


async def test_searches_without_a_target_skip_what_is_not_mounted(mixed, service):
    api, create = mixed
    docs, hidden = "viking://resources/exp-docs", "viking://resources/private"
    memories = "viking://user/assistant/memories"
    own_skill, agent_skill = "viking://user/assistant/skills", "viking://agent/skills"
    for uri in (docs + FILE, hidden + FILE, memories + "/preferences/tea.md"):
        await write(api, uri, "ViewToken " + uri)
    subscribed = {"From": "viking://user/work/skills", "To": SHARED + "/skills"}
    for name, root in (("mine", own_skill), ("team", agent_skill), ("other", subscribed["From"])):
        data = f"---\nname: {name}\ndescription: ViewToken skill\n---\n# Skill\n"
        body = {"data": data, "target_uri": root, "wait": True}
        user = {"team": "boss", "other": "work"}.get(name, "assistant")
        await api("POST", "/skills", user, view=False, json=body)
    await service.resources.wait_processed()

    context = {"mode": "context", "max_tokens": 20000}
    searches = {
        "find": ("find", {"level": [2]}),
        "find skills": ("find", {"context_type": "skill"}),
        "search": ("search", {"level": [2]}),
        "recall": ("search", context),
        "coding": ("search", {**context, "purpose": "coding"}),
        "quotas": (
            "search",
            {**context, "quotas": {"preferences": 5, "resources": 9, "skills": 5}},
        ),
        "actor": ("search", {**context, "peer_scope": "actor"}),
    }

    async def run(view=True):
        found = {}
        for name, (path, options) in searches.items():
            body = {"query": "ViewToken", **options, "limit": 50}
            body["score_threshold"] = -1 if "mode" not in options else 0
            data = await api("POST", "/search/" + path, view=view, json=body)
            assert "retrieval_errors" not in data.get("stats", {}), (name, data["stats"])
            if "entries" in data:
                found[name] = [entry["uri"] for entry in data["entries"]]
            else:
                hits = data["memories"] + data["resources"] + data["skills"]
                found[name] = [hit["uri"] for hit in hits]
        return found

    rejected = [
        ("find", {"query": " "}),
        ("search", {"query": ""}),
        ("search", {"query": "", "filter": SKILLS}),
        ("search", {"query": "ViewToken", "search_type": "keywords"}),
        ("search", {"query": "ViewToken", "search_type": "keywords", **context}),
        ("find", {"query": "", "image_url": "https://example.com/a.png"}),
        ("search", {"query": "", "image_url": "https://example.com/a.png"}),
        ("find", {"query": "ViewToken", "image_url": "ftp://example.com/a.png"}),
    ]
    item = {"query": "ViewToken", "search_as_item": True}
    item_error = await api("POST", "/search/find", view=False, status=501, json=item)

    async def errors(view=True):
        return [
            await api("POST", "/search/" + path, view=view, status=400, json=body)
            for path, body in rejected
        ]

    native, native_errors = await run(view=False), await errors(view=False)
    assert hidden + FILE in native["find"] and native["find skills"]
    await create(ROOTS)
    assert await run() == native
    work = SHARED + "/work"
    # Skills under viking://agent are in the skill category of recall, not in the default range.
    for mounts, roots, silent in (
        ([at(docs)], (docs,), {"find skills"}),
        ([at(docs), EXTERNAL[0]], (docs, work), {"find skills"}),
        ([{"From": docs, "To": SHARED + "/moved"}], (SHARED + "/moved",), {"find skills"}),
        ([at(memories)], (memories,), {"find skills"}),
        ([at(agent_skill)], (agent_skill,), set(searches) - {"coding", "quotas"}),
        ([at("viking://system")], (), set(searches)),
        ([], (), set(searches)),
    ):
        await create(mounts, ["work"] if EXTERNAL[0] in mounts else ())
        for name, uris in (await run()).items():
            if name in silent:
                assert uris == [], (mounts, name)
                continue
            assert all(any((u + "/").startswith(r + "/") for r in roots) for u in uris), (
                mounts,
                name,
                uris,
            )
            for root in roots:
                assert any((uri + "/").startswith(root + "/") for uri in uris), (mounts, name, root)
        # Requests that the native search rejects fail alike, even with nothing to search.
        assert await errors() == native_errors
        for path in ("find", "search"):
            assert await api("POST", "/search/" + path, status=501, json=item) == item_error
            body = {"query": "ViewToken", "image_url": hidden + "/a.png"}
            await api("POST", "/search/" + path, status=403, json=body)
        # A directory the request names is still required.
        for path in ("find", "search"):
            body = {"query": "ViewToken", "target_uri": hidden}
            await api("POST", "/search/" + path, status=403, json=body)

    # The account's own categories follow the same rule.
    profile = {
        "resources": {"uri": ["viking://resources"], "limit": 9, "min_score": 0},
        "preferences": {"uri": ["viking://~/memories/preferences"], "limit": 9, "min_score": 0},
        "private": {"uri": [hidden], "limit": 9, "min_score": 0},
    }
    config = json.dumps({"default": profile})
    root = RequestContext(user=UserIdentifier("team", "boss"), role=Role.ADMIN)
    await service.viking_fs.write_file(SYSTEM_CONTEXT_QUOTAS_URI, config, ctx=root)
    invalidate_retrieval_quota_config(service.viking_fs)
    body = {"query": "ViewToken", **context}
    for mounts, root in (([at(docs)], docs), ([at(memories)], memories), ([], "")):
        await create(mounts)
        data = await api("POST", "/search/search", json=body)
        assert set(data["stats"]["searched"]) == set(profile), data["stats"]
        assert "retrieval_errors" not in data["stats"]
        uris = [entry["uri"] for entry in data["entries"]]
        assert bool(uris) == bool(root) and all(uri.startswith(root) for uri in uris)

    async with mcp_tools(api) as tool:
        for mounts, shown in (
            ([at(docs)], []),
            ([subscribed], []),
            ([at(own_skill)], ["mine"]),
            ([at(agent_skill + "/team"), at(docs)], ["team"]),
            (ROOTS, ["mine", "team"]),
        ):
            await create(mounts, ["work"] if subscribed in mounts else ())
            for query in ({"query": "ViewToken"}, {"query": "", "filter": SKILLS}):
                text = await tool("find", context_type="skill", min_score=0, limit=20, **query)
                assert [n for n in ("mine", "team", "other") if f"/skills/{n}" in text] == shown, (
                    text
                )
                assert "exp-docs" not in text
        for mounts in ([], [at(docs)]):
            await create(mounts)
            for name, options, error in (
                ("find", {"query": ""}, native_errors[0]),
                ("search", {"query": ""}, native_errors[1]),
                ("search", {"query": "x", "search_type": "keywords"}, native_errors[3]),
            ):
                text = await tool(name, error_code="INVALID_ARGUMENT", **options)
                assert text.endswith(error["message"])
        # A filter is enough to search with, so this stays empty.
        await create([])
        body = {"query": "", "filter": SKILLS}
        assert (await api("POST", "/search/find", json=body))["total"] == 0
        await create([at(docs)])
        await tool(
            "find",
            query="ViewToken",
            context_type="skill",
            target_uri=agent_skill,
            error_code="PERMISSION_DENIED",
        )


@pytest.mark.parametrize("method", ["find", "search"])
async def test_retrieval_projects_aliases_before_limiting(mixed, method):
    api, create = mixed
    query = {"query": "ViewToken", "level": [2], "score_threshold": -1}
    for target in ("", "viking://"):
        query["target_uri"] = target
        result = await api("POST", "/search/" + method, json=query)
        assert {hit["uri"] for hit in result["resources"]} == {
            HOME + FILE,
            SHARED + "/work" + FILE,
            SHARED + "/shop" + FILE,
        }
    # Naming viking:// does not excuse another target that is not mounted.
    for extra in (["viking://", "viking://agent"], ["viking://agent", "viking://"]):
        await api("POST", "/search/" + method, json=dict(query, target_uri=extra), status=403)
    await create([OWN, {"From": HOME, "To": DOCS, "Access": "ro"}])
    result = await api("POST", "/search/" + method, json=dict(query, limit=2))
    assert {hit["uri"] for hit in result["resources"]} == {HOME + FILE, DOCS + FILE}


@pytest.fixture
def embedded(service, monkeypatch):
    """Give every stored text its own vector and record the embedded queries."""
    queries, stored = [], []

    def embed(self, text, is_query=False):
        (queries if is_query else stored).append(text)
        seed = "query" if is_query else str(len(stored))
        digest = hashlib.shake_256(seed.encode()).digest(self.get_dimension())
        return EmbedResult(dense_vector=[1 + byte / 256 for byte in digest])

    monkeypatch.setattr(type(service.viking_fs.query_embedder), "embed", embed)
    return queries


async def make_accounts(api, count):
    """Accounts that each share one file, and the mounts that subscribe to them."""
    names = [f"team{i}" for i in range(count)]
    for name in names:
        api.keys[name] = await api.manager.create_account(name, "owner")
        await write(api, "viking://resources/pub" + FILE, "ViewToken " + name, name)
    source = "viking://resources/pub"
    return names, [{"From": source, "Account": n, "To": f"{SHARED}/{n}"} for n in names]


async def test_recall_embedding_failures_stay_with_their_input_and_account(
    users, service, monkeypatch
):
    api, create = users
    own = "viking://user/assistant/memories/events/tea.md"
    await write(api, own, "ViewToken tea")
    names, mounts = await make_accounts(api, 1)
    await service.resources.wait_processed()
    skills, memories = at("viking://agent/skills"), at("viking://user/assistant/memories")
    await create([*mounts, skills, memories], names)
    body = {"query": "ViewToken", "mode": "context", "score_threshold": 0}

    # A text model rejects an image even after it embedded the same text for skills.
    image = {"image_url": "https://example.com/a.png", "quotas": {"skills": 2, "resources": 2}}
    for view in (False, True):
        error = await api("POST", "/search/search", view=view, json={**body, **image}, status=400)
        assert "multimodal" in error["message"]

    # Another account's broken embedder fails once and leaves the owner's searches alone.
    embedder, tried = type(service.viking_fs.query_embedder), []
    embed = embedder.embed

    def broken(self, text, is_query=False):
        if is_query and self._account_id == names[0]:
            tried.append(text)
            raise RuntimeError("down")
        return embed(self, text, is_query)

    monkeypatch.setattr(embedder, "embed", broken)
    view = RequestView(None, None)
    outside, mine = (
        service.viking_fs._get_embedder(
            RequestContext(user=UserIdentifier(account, "any"), role=Role.USER)
        )
        for account in (names[0], "team")
    )
    for _ in range(2):
        with pytest.raises(RuntimeError):
            await view.embed(outside, "q")
    assert tried == ["q"]
    assert (await view.embed(mine, "q")).dense_vector
    quotas = {"resources": 2, "events": 2}
    found = await api("POST", "/search/search", json={**body, "quotas": quotas})
    assert own in [entry["uri"] for entry in found["entries"]]


async def test_recall_reads_an_image_once(users, service, monkeypatch):
    api, create = users
    supported = "openviking.models.embedder.base.embedder_supports_multimodal"
    monkeypatch.setattr(supported, AsyncMock(return_value=True))
    ctx = RequestContext(user=UserIdentifier("team", "assistant"), role=Role.USER)
    image = "viking://user/assistant/resources/a.png"
    await service.viking_fs.write_file_bytes(image, b"\x89PNG\r\n\x1a\n", ctx=ctx)
    await create([at("viking://user/assistant")])
    read, reads = service.viking_fs._read_bytes, []

    async def record(uri, ctx):
        reads.append(uri)
        return await read(uri, ctx)

    monkeypatch.setattr(service.viking_fs, "_read_bytes", record)
    quotas = {"events": 2, "entities": 2, "resources": 2}
    body = {"query": "ViewToken", "mode": "context", "quotas": quotas}
    await api("POST", "/search/search", json={**body, "image_url": image})
    assert reads == [image]
    await create([])
    await api("POST", "/search/search", json={**body, "image_url": "ftp://a/b.png"}, status=400)


async def test_accounts_share_one_query_embedding(users, service, embedded):
    api, create = users
    names, mounts = await make_accounts(api, 3)
    await service.resources.wait_processed()
    await create([OWN, *mounts], names)
    for path, options in (("find", {}), ("search", {}), ("search", {"mode": "context"})):
        embedded.clear()
        await api("POST", "/search/" + path, json={"query": "ViewToken", **options})
        assert embedded == ["ViewToken"], (path, options)


async def test_accounts_searched_together_match_one_by_one(users, service, embedded):
    api, create = users
    names, mounts = await make_accounts(api, 10)
    await service.resources.wait_processed()
    await create(mounts, names)

    async def find(target):
        body = {"query": "ViewToken", "target_uri": target, "limit": 15, "score_threshold": -1}
        found = await api("POST", "/search/find", json=body)
        return [(hit["score"], hit["uri"], hit["abstract"]) for hit in found["resources"]]

    single = [hit for mount in mounts for hit in await find(mount["To"])]
    assert len({score for score, _, _ in single}) == len(single) > 15
    assert await find("viking://") == sorted(single, reverse=True)[:15]


@pytest.mark.parametrize("method", ["find", "search"])
async def test_image_search_reads_any_mounted_image(users, service, monkeypatch, method):
    api, create = users
    moved, work = "viking://resources/moved", EXTERNAL[0]["From"]
    places = {
        HOME: (HOME, "assistant"),
        DOCS: (moved, "assistant"),
        SHARED + "/work": (work, "work"),
    }
    for source, user in places.values():
        reader = RequestContext(user=UserIdentifier("team", user), role=Role.USER)
        await service.viking_fs.mkdir(source, ctx=reader, exist_ok=True)
        data = b"\x89PNG\r\n\x1a\n" + source.encode()
        await service.viking_fs.write_file_bytes(source + "/a.png", data, ctx=reader)
    await create([at(HOME, Access="ro"), {"From": moved, "To": DOCS}, EXTERNAL[0]], ["work"])
    seen = []

    def record(query, image_url):
        seen.append(image_url)
        return "text"

    monkeypatch.setattr(
        "openviking.service.search.service.build_multimodal_embedding_input", record
    )
    for target in ("viking://", HOME, SHARED + "/work"):
        for place, (source, _) in places.items():
            seen.clear()
            body = {"query": "", "target_uri": target, "image_url": place + "/a.png"}
            await api("POST", "/search/" + method, json=body)
            assert seen and all(source.encode() in base64.b64decode(u.split(",")[1]) for u in seen)
        # The error for a missing image names the path of the request, not its source.
        for place in (DOCS, SHARED + "/work"):
            body["image_url"] = place + "/missing.png"
            error = await api("POST", "/search/" + method, json=body, status=404)
            assert place + "/missing.png" in json.dumps(error)
            assert moved not in json.dumps(error) and work not in json.dumps(error)
        for hidden in (moved, work, "viking://resources/other"):
            body["image_url"] = hidden + "/a.png"
            await api("POST", "/search/" + method, json=body, status=403)


@pytest.mark.parametrize("method", ["find", "search"])
async def test_image_search_without_a_directory_finds_only_resources(mixed, monkeypatch, method):
    api, create = mixed
    supported = "openviking.models.embedder.base.embedder_supports_multimodal"
    monkeypatch.setattr(supported, AsyncMock(return_value=True))
    me = at("viking://user/assistant")
    memories = {}
    for user in ("assistant", "work"):
        memories[user] = f"viking://user/{user}/memories/preferences"
        await write(api, memories[user] + "/tea.md", "ViewToken tea", user)
    notes = {"From": memories["work"], "To": SHARED + "/notes"}

    async def kinds(view=True, **options):
        body = {"query": "", "image_url": "https://example.com/a.png", "limit": 50, **options}
        found = await api("POST", "/search/" + method, view=view, json=body)
        return {name for name in ("memories", "resources", "skills") if found[name]}

    unnamed = ({}, {"target_uri": ""}, {"target_uri": "viking://"})
    named = {"target_uri": [me["From"]]}
    assert await kinds(view=False, **named) == {"memories", "resources"}
    # The whole workspace, one own directory, several readers, and only another user's.
    for mounts in (None, ROOTS, [me], [me, EXTERNAL[0], notes], [EXTERNAL[0], notes]):
        if mounts:
            await create(mounts, ["work"] if EXTERNAL[0] in mounts else ())
        for options in unnamed:
            assert await kinds(mounts is not None, **options) == {"resources"}, (mounts, options)
            # A type in the request still decides.
            typed = await kinds(mounts is not None, context_type="memory", **options)
            assert typed <= {"memories"}, (mounts, options)
        if mounts and me in mounts:
            assert await kinds(**named) == {"memories", "resources"}
        if mounts and notes in mounts:
            assert await kinds(target_uri=[notes["To"]]) == {"memories"}


async def test_view_search_matches_native_rewrite_rerank_and_provenance(
    users, service, monkeypatch
):
    """Own and subscribed directories search exactly like the same files without a view."""
    api, create = users
    original = VLMConfig.get_completion_async

    async def summarize(self, prompt, *args, **kwargs):
        # Summaries follow the content, so the reranker can tell the files apart.
        found = re.search(r"ViewToken [a-z ]+", prompt)
        return f"Summary: {found[0]}" if found else await original(self, prompt, *args, **kwargs)

    monkeypatch.setattr(VLMConfig, "get_completion_async", summarize)
    copy, work = "viking://user/assistant/resources/copy", EXTERNAL[0]["From"]
    for name, text in {
        "/bread.md": "ViewToken banana bread",
        "/plain.md": "ViewToken notes",
    }.items():
        await write(api, work + name, text, "work")
        await write(api, copy + name, text)
    await write(api, HOME + "/split.md", "ViewToken banana split")
    await write(api, "viking://resources/moved" + FILE, "ViewToken banana moved")
    await service.resources.wait_processed()
    await create([OWN, EXTERNAL[0]], ["work"])
    session = (await api("POST", "/sessions", view=False, json={}))["session_id"]
    message = {"role": "user", "content": "Find my banana recipes"}
    await api("POST", f"/sessions/{session}/messages", view=False, json=message)

    prompts, reranked = [], []
    plan = [
        {"query": q, "context_type": "resource", "intent": "", "priority": 1}
        for q in ("ViewToken banana", "ViewToken notes")
    ]

    async def complete(prompt):
        prompts.append(prompt)
        return json.dumps({"reasoning": "", "queries": plan})

    class Rerank:
        def rerank_batch(self, query, documents):
            reranked.append((query, sorted(documents)))
            # Reverse text order, unlike the tied vector scores.
            order = sorted(set(documents), reverse=True)
            return [0.9 - order.index(d) / 10 for d in documents]

    planner = SimpleNamespace(get_completion_async=complete)
    resolver = service.viking_fs._vlm_resolver
    monkeypatch.setattr(resolver, "get_query_planner", AsyncMock(return_value=planner))
    monkeypatch.setattr(service.viking_fs, "retrieval_config", RetrievalConfig(enable_intent=True))
    config = SimpleNamespace(is_available=lambda: True, threshold=0.0, max_input_tokens=0)
    monkeypatch.setattr(service.viking_fs, "rerank_config", config)
    monkeypatch.setattr(RerankClient, "from_config", staticmethod(lambda _: Rerank()))

    async def run(targets, view=True, **options):
        prompts.clear()
        reranked.clear()
        body = {"query": "ViewToken", "session_id": session, "target_uri": targets, "level": [2]}
        body.update(options)
        result = await api(
            "POST", "/search/search", view=view, json={**body, "include_provenance": True}
        )
        # The native copy stands at the path the view gives the other user's directory.
        seen = json.dumps([result, prompts, reranked]).replace(copy, SHARED + "/work")
        return json.loads(seen)

    native, native_prompts, native_reranks = await run([HOME, copy], view=False)
    view, view_prompts, view_reranks = await run([HOME, SHARED + "/work"])
    # The session reaches the planner once, and every rewritten query reranks once.
    assert len(native_prompts) == 1 and "banana recipes" in native_prompts[0]
    assert view_prompts == native_prompts
    assert [q["query"] for q in view["query_plan"]["queries"]] == [p["query"] for p in plan]
    # Without a view the rewritten queries rerank concurrently, so compare them as sets.
    assert sorted(query for query, _ in native_reranks) == sorted(p["query"] for p in plan)
    assert sorted(view_reranks) == sorted(native_reranks)
    assert view["resources"] and view["resources"] == native["resources"]
    assert view["provenance"] == native["provenance"]
    for detail in view["provenance"]:
        assert detail["searched_directories"] == [HOME, SHARED + "/work"]
    # The final order is the reranked one: every query's hits follow the model's scores.
    for detail in view["provenance"]:
        hits = detail["matched_contexts"]
        assert hits and {hit["score"] for hit in hits} <= {0.9, 0.8, 0.7, 0.6}
        assert [hit["score"] for hit in hits] == sorted((h["score"] for h in hits), reverse=True)

    # Only a directory that the request names describes itself to the planner.
    typed = {"context_type": "resource"}
    moved = {"From": "viking://resources/moved", "To": DOCS}
    plain = {t: (await run(t, view=False, **typed))[1] for t in ("", "viking://")}
    named = (await run([copy, HOME], view=False, **typed))[1]
    assert named not in plain.values()
    mine = at("viking://user/assistant")
    for mounts in ([mine], [mine, moved], [OWN, moved, EXTERNAL[0]], ROOTS):
        await create(mounts, ["work"] if EXTERNAL[0] in mounts else ())
        for target, prompt in plain.items():
            assert (await run(target, **typed))[1] == prompt, (mounts, target)
    await create([OWN, EXTERNAL[0]], ["work"])
    # Another user's directory has no summary of its own to describe it.
    assert (await run([SHARED + "/work", HOME], **typed))[1] == plain[""]
    named = (await run([HOME, copy], view=False, **typed))[1]
    assert (await run([HOME, SHARED + "/work"], **typed))[1] == named

    # Without a usable rerank client the vector scores stay, as without a view.
    monkeypatch.setattr(RerankClient, "from_config", staticmethod(lambda _: None))
    native, _, _ = await run([HOME, copy], view=False)
    view, _, _ = await run([HOME, SHARED + "/work"])
    scores = [[hit["score"] for hit in result["resources"]] for result in (native, view)]
    assert scores[0] and scores[0] == scores[1]
    monkeypatch.setattr(RerankClient, "from_config", staticmethod(lambda _: Rerank()))

    # An inner mount stays excluded from ranking and provenance, and rerank still runs.
    inner = {"From": "viking://resources/moved", "To": HOME + "/inner"}
    await create([OWN, EXTERNAL[0], inner], ["work"])
    await write(api, HOME + "/inner/hidden.md", "ViewToken banana hidden")
    await service.resources.wait_processed()
    result, _, reranks = await run([HOME, SHARED + "/work"])
    assert len(reranks) == 2 and HOME + "/inner" + FILE in [h["uri"] for h in result["resources"]]
    dumped = json.dumps(result)
    for absent in ("hidden", "viking://resources/moved", work, "viking://user/work"):
        assert absent not in dumped
    for detail in result["provenance"]:
        assert set(detail["searched_directories"]) <= {HOME, HOME + "/inner", SHARED + "/work"}


async def test_recall_includes_subscriptions(mixed, service, monkeypatch):
    api, create = mixed
    memory = "viking://user/work/memories/preferences"
    await write(api, memory + "/tea.md", "ViewToken likes tea", "work")
    await service.resources.wait_processed()
    note = SHARED + "/work-memories/preferences/tea.md"
    remember = {"From": "viking://user/work/memories", "To": SHARED + "/work-memories"}
    shared = at("viking://resources", Access="ro")
    skills = at("viking://agent/skills", Access="ro")
    await create([OWN, shared, skills, *EXTERNAL, remember], ["work", "shop"])

    async def entries(**options):
        body = {"query": "ViewToken", "mode": "context", "score_threshold": 0}
        body.update(limit=50, max_tokens=20000, detail="full")
        data = await api("POST", "/search/search", json={**body, **options})
        return {item["uri"]: item["category"] for item in data["entries"]}

    work = SHARED + "/work" + FILE
    found = await entries()
    assert (found[HOME + FILE], found[work], found[note]) == (
        "resources",
        "resources",
        "preferences",
    )
    assert note in await entries(quotas={"preferences": 3})
    # A category with nothing mounted stays empty instead of searching the default directories.
    await create([{"From": memory, "To": SHARED + "/tastes"}], ["work"])
    assert SHARED + "/tastes/tea.md" in await entries(quotas={"preferences": 3})
    assert await entries(quotas={"events": 3}) == {}
    await create([OWN, shared, skills, *EXTERNAL, remember], ["work", "shop"])
    # One unavailable source does not empty automatic recall. An explicit search reports it.
    await remove_user(api, "work")
    found = await entries()
    assert {HOME + FILE, SHARED + "/shop" + FILE} <= set(found) and not {work, note} & set(found)
    await api("POST", "/search/find", json={"query": "ViewToken"}, status=403)
    # Recall uses the session only if the view includes the whole personal space, writable.
    opened, get = [], service.sessions.get

    async def record(session_id, ctx, **kwargs):
        opened.append(ctx.view)
        return await get(session_id, ctx, **kwargs)

    monkeypatch.setattr(service.sessions, "get", record)
    for personal, expected in ((OWN, [None]), (dict(OWN, Access="ro"), []), (at(HOME), [])):
        await create([personal, shared, skills])
        assert HOME + FILE in await entries(session_id="s1", dedup_turns=1)
        assert opened == expected
        opened.clear()
    body = {"query": "ViewToken", "session_id": "s1", "target_uri": HOME}
    await api("POST", "/search/search", json=body, status=403)
    sessions, session = [], service.sessions.session
    monkeypatch.setattr(service.search, "is_intent_enabled", lambda: True)
    monkeypatch.setattr(
        service.sessions, "session", lambda ctx, *a: sessions.append(ctx.view) or session(ctx, *a)
    )
    await create([OWN])
    await api("POST", "/search/search", json=body)
    assert sessions == [None]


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


async def test_mcp_mutations_check_the_literal_path_before_variables(users):
    api, create = users
    project = "viking://resources/project"
    await write(api, project + FILE, "original")
    await create([at(project)])
    async with mcp_tools(api) as tool:
        for uri, code in [
            ("viking://nosuchroot/a/{calendar:invalid}", "INVALID_URI"),
            (project + "/x?date={calendar:invalid}", "INVALID_URI"),
            ("viking://~/resources/../{calendar:invalid}", "INVALID_URI"),
            ("viking://resources/{calendar:year}/leaf", "PERMISSION_DENIED"),
        ]:
            await tool("rm", uri=uri, error_code=code)
            await tool("mv", from_uri=uri, to_uri=project + "/new.md", error_code=code)
            await tool("mv", from_uri=project + FILE, to_uri=uri, error_code=code)
        await tool("session_history", action="overview", error_code="PERMISSION_DENIED")

    assert await api("GET", "/content/read", params={"uri": project + FILE}) == "original"


async def test_session_tools_drop_the_view_for_one_call_only(users):
    from openviking.server.mcp_endpoint import _mcp_ctx, mcp

    api, create = users
    outside = "viking://resources/outside"
    await write(api, outside + FILE, "outside")
    remember = {"messages": [{"role": "user", "content": "I like tea"}]}
    read = {"uris": outside + FILE}
    async with mcp_tools(api) as tool:
        await create([dict(OWN, Access="ro")])
        await tool("remember", error_code="PERMISSION_DENIED", **remember)
        await create([OWN])
        assert "Submitted 1 message" in await tool("remember", **remember)
        await tool("list", uri=outside, error_code="PERMISSION_DENIED")

        # Calls of one MCP session or request can share a context.
        table = await asyncio.to_thread(
            api.state.view_store.select,
            (await asyncio.to_thread(api.state.view_store.owner, "team", "assistant"), "desk"),
            "team",
            "assistant",
        )
        view = RequestView(table, api.manager)
        user = UserIdentifier("team", "assistant")
        shared = RequestContext(user=user, role=Role.USER, view=view)
        token = _mcp_ctx.set(shared)
        try:
            for name, arguments in (("remember", remember), ("session_history", {})):
                await mcp.call_tool(name, arguments)
                results = [await mcp.call_tool("read", read)]
                results += (
                    await asyncio.gather(
                        *(
                            mcp.call_tool(*call)
                            for call in [("read", read), (name, arguments), ("read", read)] * 3
                        )
                    )
                )[::3]
                assert _mcp_ctx.get() is shared and shared.view is view
                for result in results:
                    text = result.content[0].text
                    assert "PERMISSION_DENIED" in text or "outside the selected view" in text
        finally:
            _mcp_ctx.reset(token)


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
        await remove_user(api, "work")
        partial = await tool("read", uris=[work, SHARED + "/shop" + FILE])
        assert "ViewToken shop" in partial and "expired" in partial


async def test_directory_task_access_follows_replaced_view(users):
    api, create = users
    owner = {"account_id": "team", "user_id": "assistant"}
    tracker = get_task_tracker()
    task = await tracker.create(
        "directory_expire", "directory_task", meta={"target": "sessions"}, **owner
    )
    await tracker.start(task.task_id, **owner)
    path = "/tasks/" + task.task_id
    await create([])
    await api("GET", path, status=403)
    await api("POST", path + "/cancel", status=403)
    assert (await api("GET", path, view=False))["status"] == "running"
    await create([at("viking://user/assistant/sessions")])
    assert (await api("GET", path))["status"] == "running"
    await api("POST", path + "/cancel")
    assert (await api("GET", path))["status"] in ("cancelling", "cancelled")


async def test_signed_uploads_keep_the_target_chosen_when_signing(users, service, monkeypatch):
    api, create = users
    top, project = "viking://resources", "viking://resources/project"
    await write(api, project + FILE, "one")
    await write(api, top + "/later" + FILE, "one")
    account = await api.manager.create_account("external", "owner")
    api.keys["remote"] = account
    await api("POST", "/fs/mkdir", "remote", view=False, json={"uri": top + "/sdk"})
    settings = "/user-settings/add-locations"

    async def default(uri):
        await api("PATCH", settings, view=False, json={"resource_uri": uri})

    async def put(url, name, content):
        response = await api.client.post(
            url[url.index("/api/") :],
            files={"file": (name, content)},
            data={"upload_mode": "shared"},
        )
        assert response.status_code == 200, response.text
        result = response.json()["result"]
        if name.endswith("a.md"):
            task = await finish(api, result["task_id"], view=False)
            assert task["status"] == "completed", task
        return result

    def link(text):
        return next(line.strip(" '") for line in text.splitlines() if "?token=" in line)

    png = b"\x89PNG\r\n\x1a\n" + b"0" * 32
    async with mcp_tools(api) as tool:
        # A media file goes to a dated directory, which the same rule applies to.
        await write(api, EXTERNAL[0]["From"] + FILE, "published", "work")
        media = {"images": "photo.png", "audio": "clip.mp3", "video": "clip.mp4"}
        for folder, name in media.items():
            inside = top + "/" + folder
            for mounts in (
                [at(top), dict(EXTERNAL[0], To=inside)],
                [at(top), {"From": project, "To": inside}],
            ):
                await create(mounts, ["work"])
                await tool("add_resource", path="./" + name, error_code="PERMISSION_DENIED")
                for other in media.values():
                    if other != name:
                        assert "?token=" in await tool("add_resource", path="./" + other)
        await create([at(top)])
        for name in media.values():
            url = link(await tool("add_resource", path="./" + name))
            assert upload_token_store.peek(url.rpartition("=")[2]).parent.startswith(top + "/")

        await create(ROOTS)
        for name, content in (("paper.md", b"# Paper"), ("photo.png", png)):
            url = link(await tool("add_resource", path="./" + name))
            token = upload_token_store.peek(url.rpartition("=")[2])
            assert token.view_name is None
            await default(top + "/later")
            signed = (await put(url, name, content))["root_uri"]
            await api("DELETE", settings, view=False)
            temp_id = await upload(api, content, name, view=False)
            native = await api("POST", "/resources", view=False, json={"temp_file_id": temp_id})
            native = native["root_uri"]
            assert signed.rpartition("/")[0] == native.rpartition("/")[0]
            assert native.rpartition("/")[2].startswith(signed.rpartition("/")[2])

        # A saved default and an explicit target are fixed the same way, and need no other mount.
        await create([at(project)])
        await default(project)
        links = [link(await tool("add_resource", path="./a.md"))]
        links.append(link(await tool("add_resource", path="./b.md", to=project + "/b")))
        await default(top + "/later")
        await create([])
        for url, name in zip(links, ("a.md", "b.md"), strict=True):
            assert (await put(url, name, b"# A"))["root_uri"].startswith(project + "/")
        await api("DELETE", settings, view=False)

        skill = b"---\nname: tidy\ndescription: tidy files\n---\n# Tidy\n"
        mine = at("viking://user/assistant/skills")
        await create([mine])
        url = link(await tool("add_skill", path="./SKILL.md"))
        token = upload_token_store.peek(url.rpartition("=")[2])
        assert (token.view_name, token.skill_target_uri) == (None, mine["From"])
        assert mine["From"] + "/tidy" in json.dumps(await put(url, "SKILL.md", skill))
        installed = [t for t in await api("GET", "/tasks") if t["task_type"] == "add_skill"]
        assert [t["meta"]["target_uri"] for t in installed] == [mine["From"]]

        # The upload imports without the view. Until it names its result, its task has no
        # target, so only a view of every top-level directory shows it.
        queue, held = get_queue_manager(), []
        enqueue = queue.enqueue

        async def hold(name, *args, **kwargs):
            if name != QueueManager.ADD_RESOURCE:
                return await enqueue(name, *args, **kwargs)
            held.append((copy_context(), enqueue(name, *args, **kwargs)))

        no_split = {"path": "./whole.md", "parent": project, "args": {"parse_mode": "no_split"}}
        await create([at(project)])

        async def pending(fails):
            held.clear()
            with monkeypatch.context() as patch:
                patch.setattr(queue, "enqueue", hold)
                url = link(await tool("add_resource", **no_split))
                path = "/tasks/" + (await put(url, "whole.md", b"# Whole"))["task_id"]
            task = await api("GET", path, view=False)
            assert (task["status"], task["resource_id"]) == ("pending", None)
            assert "parent" not in task["meta"]
            await api("GET", path, status=403)
            assert path[7:] not in {t["task_id"] for t in await api("GET", "/tasks")}
            with monkeypatch.context() as patch:
                if fails:
                    patch.setattr(service.resources, "_execute_resource_ingestion", fail)
                for context, message in held:
                    await asyncio.create_task(message, context=context)
                return path, await finish(api, path[7:], view=False)

        async def fail(**kwargs):
            raise RuntimeError("parser failed")

        # Once the import names its result, the project view shows it.
        path, task = await pending(fails=False)
        assert task["status"] == "completed" and task["resource_id"].startswith(project + "/")
        assert (await api("GET", path))["task_id"] == path[7:]
        assert path[7:] in {t["task_id"] for t in await api("GET", "/tasks")}
        # A failure before that leaves it without a target, so the project view never shows it.
        path, task = await pending(fails=True)
        assert (task["status"], task["resource_id"]) == ("failed", None), task
        await api("GET", path, status=403)
        await api("POST", path + "/cancel", status=403)
        assert path[7:] not in {t["task_id"] for t in await api("GET", "/tasks")}
        await create(ROOTS)
        assert (await api("GET", path))["status"] == "failed"
        await create([at(project)])

        # Signing rejects a target that is read-only, subscribed, moved or missing.
        sdk = at(top + "/sdk", Account="external")
        for mounts, to in (
            ([at(project, Access="ro")], project),
            ([sdk], top + "/sdk"),
            ([{"From": project, "To": top + "/moved"}], top + "/moved"),
            ([], project),
            ([at(project)], ""),
        ):
            await create(mounts, ["remote"] if sdk in mounts else ())
            options = {"parent": to} if to else {}
            await tool("add_resource", path="./a.md", error_code="PERMISSION_DENIED", **options)
        for mounts in ([dict(mine, Access="ro")], []):
            await create(mounts)
            await tool("add_skill", path="./SKILL.md", error_code="PERMISSION_DENIED")

        # A download link still reads through the view it was created in.
        await create([{"From": project, "To": top + "/moved"}])
        url = link(await tool("download", uri=top + "/moved" + FILE))
        assert (await api.client.get(url[url.index("/api/") :])).text == "one"


async def upload(api, content, name="paper.md", **kwargs):
    files = {"file": (name, content)}
    data = {"upload_mode": "shared"}
    result = await api("POST", "/resources/temp_upload", files=files, data=data, **kwargs)
    return result["temp_file_id"]


async def finish(api, task_id, **kwargs):
    async with asyncio.timeout(30):
        while (task := await api("GET", "/tasks/" + task_id, **kwargs))["status"] in (
            "pending",
            "running",
        ):
            await asyncio.sleep(0.05)
    return task


async def test_shared_upload_needs_only_the_import_target(users, service, monkeypatch):
    api, create = users
    monkeypatch.setattr("openviking.server.temp_upload_store._SHARED_STORAGE_CHUNK_SIZE", 8)
    await write(api, HOME + FILE, "existing")
    await create([])
    temp_id = await upload(api, b"# Paper\n\nUploadToken")
    day = temp_id.removeprefix("shared_")[:8]
    bucket = f"viking://buckets/temp/assistant/{day[:4]}/{day[4:6]}/{day[6:]}"
    await create([at(HOME)])
    query = {"params": {"task_type": "add_resource"}, "view": False}
    before = await api("GET", "/tasks", **query)
    for body, status in [
        ({"temp_file_id": temp_id, "parent": HOME + "-old"}, 403),
        ({"temp_file_id": await upload(api, b"other", user="work", view=False)}, 403),
    ]:
        await api("POST", "/resources", json={"parent": HOME, **body}, status=status)
    assert await api("GET", "/tasks", **query) == before
    await api("GET", "/fs/ls", params={"uri": bucket}, status=403)

    body = {"temp_file_id": temp_id, "parent": HOME}
    result = await api("POST", "/resources", json=body)
    assert (await finish(api, result["task_id"]))["status"] == "completed"
    hits = await api("POST", "/search/grep", json={"uri": HOME, "pattern": "UploadToken"})
    assert hits["matches"]
    assert await api("GET", "/content/read", params={"uri": HOME + FILE}) == "existing"

    # The ID, not stored metadata, selects the file read outside the view.
    ctx = RequestContext(user=UserIdentifier("team", "assistant"), role=Role.USER)
    meta_uri = f"{bucket}/up-{temp_id.rpartition('-')[2]}/meta"
    meta = json.loads(await service.viking_fs.read_file(meta_uri, ctx=ctx))
    meta["storage_uri"] = bucket + "/up-other/content"
    await service.viking_fs.write_file(meta_uri, json.dumps(meta), ctx=ctx)
    await api("POST", "/resources", json=body, status=403)


async def test_pack_import_task_follows_its_destination(users):
    api, create = users
    project = "viking://resources/project"
    await write(api, project + FILE, "existing")
    await create([at(project)])
    temp_id = await upload(api, build_ovpack_bytes("pack"), "pack.ovpack")
    body = {"temp_file_id": temp_id, "parent": project, "wait": False}
    path = "/tasks/" + (await api("POST", "/pack/import", json=body))["task_id"]
    task = await finish(api, path.rpartition("/")[2])
    assert task["status"] == "completed", task
    assert (task["meta"]["parent"], task["result"]["uri"]) == (project, project + "/pack")
    lease = task["resource_id"]
    assert lease.startswith("viking://buckets/temp/assistant/")
    query = {"params": {"resource_id": lease}}
    assert [t["resource_id"] for t in await api("GET", "/tasks", **query)] == [lease]
    # The upload is not the target. Neither is that of a restore, which writes the whole account.
    owner = {"account_id": "team", "user_id": "assistant"}
    restore = await get_task_tracker().create("pack_restore", lease, **owner)
    await create([at("viking://buckets")])
    assert await api("GET", "/tasks", **query) == []
    for uri in (path, "/tasks/" + restore.task_id):
        await api("GET", uri, status=403)


async def test_tasks_need_their_target_in_place(users):
    api, create = users
    project, other = "viking://resources/project", "viking://resources/other"
    for uri in (project, other):
        await write(api, uri + FILE, "one")
    owner = {"account_id": "team", "user_id": "assistant"}
    tracker = get_task_tracker()
    # Every record names its target where its task type keeps it, and a source elsewhere.
    compiled = {"request": {"from": [other], "to": project + "/a", "skill": other}}
    connector = {"request": {"submit": {"to": project}, "uri": other}}
    skills = "viking://agent/skills"
    records = [
        ("add_resource", project + "/a", {"parent": other, "source_path": other}),
        ("add_resource", None, {"parent": project}),
        ("content_write", project + FILE, None),
        ("connector_import", project, connector),
        ("compile", other, compiled),
        ("pack_import", other, {"parent": project}),
        ("pack_export", project, None),
    ]
    tasks = [await tracker.create(kind, uri, meta=meta, **owner) for kind, uri, meta in records]
    skill = await tracker.create("add_skill", None, meta={"target_uri": skills}, **owner)
    unknown = await tracker.create("add_skill", None, **owner)
    everything = {task.task_id for task in (*tasks, skill, unknown)}
    listed = {task.task_id for task in tasks}
    for mounts, expected in (
        ([{"From": project, "To": "viking://resources/moved"}, at(other)], set()),
        ([at(project, Access="ro")], listed),
        ([at(skills)], {skill.task_id}),
        (ROOTS, everything),
    ):
        await create(mounts)
        assert {task["task_id"] for task in await api("GET", "/tasks")} == expected
        for task_id in everything:
            await api("GET", "/tasks/" + task_id, status=200 if task_id in expected else 403)
    path = f"/tasks/{tasks[0].task_id}/cancel"
    await create([at(other)])
    await api("POST", path, status=403)
    await create([at(project, Access="ro")])
    await api("POST", path)
    stolen = await tracker.create("add_resource", project, account_id="team", user_id="work")
    assert stolen.task_id not in {task["task_id"] for task in await api("GET", "/tasks")}
    await api("GET", "/tasks/" + stolen.task_id, status=404)


async def test_watches_need_their_target_in_place(users, service):
    api, create = users
    project, other = "viking://resources/project", "viking://resources/other"
    for uri in (project, other):
        await write(api, uri + FILE, "one")
    owner = {"account_id": "team", "user_id": "assistant"}
    watch = await service.watch_manager.create_task(
        "https://example.com/a.md", to_uri=project + "/a", parent_uri=other, **owner
    )
    path, body = "/watches/" + watch.task_id, {"json": {"reason": "changed"}}
    for mounts, read, write_ in (
        ([at(project)], 200, 200),
        ([at(project, Access="ro")], 200, 403),
        ([at(other)], 403, 403),
        ([{"From": project, "To": "viking://resources/moved"}, at(other)], 403, 403),
    ):
        await create(mounts)
        for page in ({}, {"limit": 1}):
            result = await api("GET", "/watches", params=page)
            assert (result["total"], len(result["tasks"])) == ((1, 1) if read == 200 else (0, 0))
        await api("GET", path, status=read)
        await api("PATCH", path, status=write_, **body)


async def test_cleanup_requires_every_scanned_root(users, service, monkeypatch):
    api, create = users
    ctx = RequestContext(user=UserIdentifier("team", "assistant"), role=Role.USER)
    seen = set()
    ls = service.viking_fs.ls

    async def record(uri, *args, **kwargs):
        seen.add(uri)
        return await ls(uri, *args, **kwargs)

    monkeypatch.setattr(service.viking_fs, "ls", record)
    processor = DirectoryTaskProcessor(service.fs, service.viking_fs, service.sessions)
    for target in ("events", "sessions", "temp", "memory_bucket", "all"):
        seen.clear()
        message = DirectoryTaskMessage("unused", target, 1, 0, "team", "assistant")
        await processor.execute(message)
        scanned = {u for u in seen if not any(u.startswith(o + "/") for o in seen)}
        assert scanned == set(directory_task_roots(ctx, target))

    temp, images = at("viking://buckets/temp"), at("viking://buckets/user")
    for mounts, allowed in [
        ([], ()),
        ([OWN], ("events", "sessions")),
        ([temp], ("temp",)),
        ([dict(temp, Access="ro")], ()),
        ([images], ("memory_bucket",)),
        ([OWN, temp], ("events", "sessions", "temp")),
        ([OWN, temp, images], ("events", "sessions", "temp", "memory_bucket", "all", None)),
    ]:
        await create(mounts)
        for target in ("events", "sessions", "temp", "memory_bucket", "all", None):
            args = {"older_than": "3650d", **({"target": target} if target else {})}
            body = {"task_type": "directory_expire", "args": args}
            if target not in allowed:
                await api("POST", "/tasks/emit", json=body, status=403)
                continue
            task = await api("POST", "/tasks/emit", json=body, status=202)
            assert (await finish(api, task["task_id"]))["status"] == "completed"


async def test_account_cleanup_requires_the_whole_workspace(users):
    api, _ = users
    args = {"older_than": "3650d", "target": "events", "scope": "account"}
    body = {"task_type": "directory_expire", "args": args}

    async def select(mounts):
        view = {"view": {"Name": "desk", "Mounts": mounts}}
        await api("POST", "/views", "boss", view=False, json=view)

    # Every directory of the caller is included, but other users are cleaned too.
    await select([OWN])
    await api("POST", "/tasks/emit", "boss", json=body, status=403)
    await select(ROOTS)
    task = await api("POST", "/tasks/emit", "boss", json=body, status=202)
    await finish(api, task["task_id"], user="boss")
    await select([OWN])
    await api("GET", "/tasks/" + task["task_id"], "boss", status=403)


@pytest.mark.parametrize("user", ["assistant", "root"])
async def test_task_pages_skip_hidden_tasks(users, service, user):
    api, _ = users
    account, name = ("default", "default") if user == "root" else ("team", "assistant")
    if user == "root":
        path = f"/admin/accounts/{account}/users"
        await api("POST", path, "root", view=False, json={"user_id": name})
        api.state.auth_plugin = DevAuthPlugin()
    roots = [at("viking://resources")]
    body = {"view": {"Name": "desk", "Mounts": roots}}
    await api("POST", "/views", user, view=False, json=body)
    tracker = get_task_tracker()
    owner = {"account_id": account, "user_id": name}
    shown = []
    for number in range(12):
        visible = number % 4 == 1
        target = "viking://resources/project" if visible else "viking://agent/private"
        task = await tracker.create("add_resource", target, **owner)
        shown += [task.task_id] * visible
        await tracker.create("directory_expire", "directory_task", meta={"target": "temp"}, **owner)
    shown.reverse()
    assert [t["task_id"] for t in await api("GET", "/tasks", user, params={"limit": 2})] == shown[
        :2
    ]
    found, cursor = [], None
    for _ in shown:
        params = {"pagination": "cursor", "limit": 1, **({"cursor": cursor} if cursor else {})}
        page = await api("GET", "/tasks", user, params=params)
        assert len(page["items"]) == 1
        found += [t["task_id"] for t in page["items"]]
        cursor = page["next_cursor"]
        assert page["has_more"] == bool(cursor)
        if not cursor:
            break
    assert (found, cursor) == (shown, None)
    if user == "root":
        # ROOT manages every watch, but its view only shows its own.
        project = "viking://resources/project"
        for watcher in (owner, {"account_id": "team", "user_id": "work"}):
            await service.watch_manager.create_task(
                "https://example.com/a.md", to_uri=f"{project}/{watcher['user_id']}", **watcher
            )
        for page in ({}, {"limit": 5}):
            result = await api("GET", "/watches", user, params=page)
            assert result["total"] == 1 and result["tasks"][0]["user_id"] == name
        # The full workspace lists the same own maintenance task that its detail route allows.
        body["view"]["Mounts"] = ROOTS
        await api("POST", "/views", user, view=False, json=body)
        dump = await tracker.create("pack_backup_full", **owner)
        system = await tracker.create("pack_backup_full", account_id="_system", user_id="root")
        listed = {t["task_id"] for t in await api("GET", "/tasks", user, params={"limit": 200})}
        assert dump.task_id in listed and system.task_id not in listed
        await api("GET", "/tasks/" + dump.task_id, user)
        await api("GET", "/tasks/" + system.task_id, user, status=403)


async def test_search_skips_mounted_buckets(mixed):
    api, create = mixed
    temp_id = await upload(api, b"ViewToken temporary", view=False)
    assert temp_id
    await create([at(HOME), at("viking://buckets/temp")])
    query = {"query": "ViewToken", "level": [2], "score_threshold": -1}
    for method in ("find", "search"):
        for target in ("viking://", "viking://user"):
            body = dict(query, target_uri=target)
            result = await api("POST", "/search/" + method, json=body)
            assert [hit["uri"] for hit in result["resources"]] == [HOME + FILE]
        body = dict(query, target_uri="viking://buckets/temp")
        await api("POST", "/search/" + method, json=body, status=400)
