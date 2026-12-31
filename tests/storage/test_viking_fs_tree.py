# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import asyncio
import json
import threading
from datetime import datetime, timezone
from functools import partial
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.pyagfs.exceptions import AGFSHTTPError, AGFSNotFoundError
from openviking.server.identity import RequestContext, Role
from openviking.storage import viking_fs as viking_fs_module
from openviking.storage.acl import AclAction, AclLevel
from openviking.storage.expr import And, Eq, Or, PathScope
from openviking.storage.viking_fs import VikingFS
from openviking.storage.viking_fs import _tree as tree_module
from openviking.storage.viking_fs._tree import read_indexed_tree
from openviking.storage.viking_vector_index_backend import VikingVectorIndexBackend
from openviking_cli.session.user_id import UserIdentifier


class _DummyAgfs:
    def stat(self, _path, ctx=None):
        """Return a minimal stat payload for paths assumed to exist in tree tests."""
        return {}


class _FixedDatetime(datetime):
    @classmethod
    def now(cls, tz=None):
        return cls(2026, 6, 11, 1, 0, 0, tzinfo=timezone.utc)


def _default_ctx() -> RequestContext:
    return RequestContext(user=UserIdentifier.the_default_user(), role=Role.ROOT)


@pytest.mark.asyncio
async def test_stat_queries_lock_status_only_when_requested(monkeypatch, fs):
    path = "/local/default/resources/example.md"
    lock_queries = []

    async def resolve_uri(uri, _ctx):
        return uri

    async def ensure_access(_uri, _ctx):
        return None

    async def stat_path(_path):
        return {"name": "example.md", "isDir": False}

    async def is_path_locked(queried_path):
        lock_queries.append(queried_path)
        return True

    monkeypatch.setattr(fs, "resolve_uri", resolve_uri)
    monkeypatch.setattr(fs, "_ensure_access", ensure_access)
    monkeypatch.setattr(fs, "_uri_to_path", lambda _uri, **_kwargs: path)
    monkeypatch.setattr(fs._async_agfs, "stat", stat_path)
    monkeypatch.setattr(fs, "_is_path_locked_async", is_path_locked)

    result = await fs.stat("viking://resources/example.md", ctx=_default_ctx())

    assert "isLocked" not in result
    assert lock_queries == []

    result = await fs.stat(
        "viking://resources/example.md",
        ctx=_default_ctx(),
        extra_fields=("locked",),
    )

    assert result["isLocked"] is True
    assert lock_queries == [path]


@pytest.mark.asyncio
async def test_stat_returns_l2_vector_count_as_count(monkeypatch, fs):
    path = "/local/default/resources/docs"
    vector_store = SimpleNamespace(
        count=AsyncMock(return_value=4),
    )

    async def resolve_uri(uri, _ctx):
        return uri

    async def stat_path(_path):
        return {"name": "docs", "isDir": True}

    monkeypatch.setattr(fs, "resolve_uri", resolve_uri)
    monkeypatch.setattr(fs, "_uri_to_path", lambda _uri, **_kwargs: path)
    monkeypatch.setattr(fs._async_agfs, "stat", stat_path)
    monkeypatch.setattr(fs, "_get_vector_store", lambda: vector_store)

    default = await fs.stat("viking://resources/docs", ctx=_default_ctx())
    assert "count" not in default
    vector_store.count.assert_not_awaited()

    result = await fs.stat("viking://resources/docs", ctx=_default_ctx(), extra_fields=("count",))

    assert result["count"] == 4
    assert "l2_count" not in result
    vector_store.count.assert_awaited_once_with(
        filter=And(
            [
                PathScope("uri", "viking://resources/docs", depth=-1),
                Eq("level", 2),
            ]
        ),
        ctx=_default_ctx(),
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("extra_fields", "expected", "count_calls"),
    [
        (["count"], {"count": 4}, 1),
        (["l2_count"], {}, 0),
        (["count", "l2_count"], {"count": 4}, 1),
    ],
)
async def test_directory_count_is_l2_only_and_legacy_l2_count_is_ignored(
    monkeypatch,
    fs,
    extra_fields,
    expected,
    count_calls,
):
    vector_store = SimpleNamespace(
        count=AsyncMock(return_value=4),
    )
    monkeypatch.setattr(fs, "_get_vector_store", lambda: vector_store)
    entry = {
        "name": "docs",
        "isDir": True,
        "uri": "viking://resources/docs",
    }

    await fs._augment_entries_extra_fields([entry], extra_fields, ctx=_default_ctx())

    assert {key: entry[key] for key in expected} == expected
    assert "l2_count" not in entry
    assert vector_store.count.await_count == count_calls
    if count_calls:
        vector_store.count.assert_awaited_once_with(
            filter=And(
                [
                    PathScope("uri", "viking://resources/docs", depth=-1),
                    Eq("level", 2),
                ]
            ),
            ctx=_default_ctx(),
        )


# ── Shared fixtures / builders ──────────────────────────────────────────────


@pytest.fixture
def fs() -> VikingFS:
    """Fresh VikingFS backed by a dummy AGFS client."""
    return VikingFS(agfs=_DummyAgfs())


def _std_path_to_uri(path, **_kwargs):
    """Map account-isolated path back to a viking:// URI (test convention)."""
    return path.replace("/local/test_account/", "viking://")


def make_entry(
    path,
    name=None,
    *,
    size=0,
    mode=0o755,
    mod_time="2026-01-01T00:00:00Z",
    is_dir=True,
    extra=None,
):
    """Build a Rust-shaped TreeEntry dict for tests.

    ``rel_path`` is normalized by ``patch_tree_env`` for tree traversal tests,
    matching the binding contract where it is relative to the query root.
    ``name`` defaults to the last path component when not given.
    """
    if name is None:
        name = path.rstrip("/").rsplit("/", 1)[-1]
    return {
        "path": path,
        "rel_path": path.replace("/local/test_account/", ""),
        "info": {
            "name": name,
            "size": size,
            "mode": mode,
            "modTime": mod_time,
            "isDir": is_dir,
        },
        "extra": extra or {},
    }


def _query_relative_path(path: str, query_root: str) -> str:
    base = query_root.rstrip("/")
    normalized = path.rstrip("/")
    if normalized == base:
        return ""
    if normalized.startswith(f"{base}/"):
        return normalized[len(base) + 1 :]
    return path.replace("/local/test_account/", "")


def _with_query_relative_paths(entries, query_root: str):
    normalized_entries = []
    for entry in entries:
        normalized = dict(entry)
        normalized["rel_path"] = _query_relative_path(str(entry["path"]), query_root)
        normalized_entries.append(normalized)
    return normalized_entries


def patch_visibility(monkeypatch, fs, *, is_accessible=True):
    """Patch ACL + URI mapping used by visibility checks."""
    monkeypatch.setattr(
        fs,
        "_is_accessible",
        is_accessible if callable(is_accessible) else (lambda _uri, _ctx: is_accessible),
    )
    monkeypatch.setattr(fs, "_path_to_uri", _std_path_to_uri)


def patch_tree_env(
    monkeypatch,
    fs,
    entries_or_fn,
    *,
    is_accessible=True,
    uri_to_path="/local/test_account/resources",
):
    """Install the standard monkeypatch set for tree traversal tests.

    ``entries_or_fn`` may be a list of entries (returned by a generated fake
    ``tree_directory``) or a custom async ``tree_directory`` callable when a
    test needs to capture the arguments passed to Rust.
    """
    if callable(entries_or_fn):
        fake_tree = entries_or_fn
    else:

        async def fake_tree(path, **_kwargs):
            return _with_query_relative_paths(entries_or_fn, path)

    monkeypatch.setattr(fs._async_agfs, "tree_directory", fake_tree)
    monkeypatch.setattr(fs, "_uri_to_path", lambda _uri, **_kwargs: uri_to_path)
    monkeypatch.setattr(fs, "_ctx_or_default", lambda _ctx=None: _default_ctx())
    patch_visibility(monkeypatch, fs, is_accessible=is_accessible)


@pytest.mark.asyncio
async def test_tree_filters_hidden_subtrees_and_preserves_nested_user_names(monkeypatch, fs):
    root = "/local/test_account"
    visible_paths = [
        "resources",
        "resources/tasks",
        "resources/tasks/demo.md",
        "resources/_system",
        "resources/_system/notes.md",
        "user",
        "agent",
        "system",
    ]
    hidden_paths = [
        "session",
        "tasks/hidden.md",
        "_system",
        "temp",
        "resources/.path.ovlock/child",
        "resources/.exact.ovlock.notes.md.0123abcd",
        "resources/.sync_log.json",
        "resources/.redirect.json",
        "resources/secret.md",
    ]
    entries = [
        make_entry(f"{root}/{path}", is_dir=not path.endswith(".md"))
        for path in visible_paths + hidden_paths
    ]
    patch_tree_env(
        monkeypatch,
        fs,
        entries,
        is_accessible=lambda uri, _ctx: uri != "viking://resources/secret.md",
        uri_to_path=root,
    )

    result = await fs.tree("viking://", show_all_hidden=True, ctx=_default_ctx())

    assert [entry["uri"] for entry in result] == [f"viking://{path}" for path in visible_paths]


# ── _iter_visible_tree_entries tests ──


@pytest.mark.asyncio
async def test_tree_offsets_count_visible_entries_across_backend_pages(monkeypatch, fs):
    invisible = [
        make_entry(f"/local/test_account/resources/hidden-{i}.md", is_dir=False) for i in range(256)
    ]
    visible = [
        make_entry(f"/local/test_account/resources/{name}.md", is_dir=False)
        for name in ("skip", "first", "second", "last")
    ]
    entries = invisible + visible
    pages = []

    async def fake_tree_directory(path, *, offset, node_limit, **kwargs):
        pages.append((offset, node_limit))
        end = offset + node_limit if node_limit is not None else None
        return _with_query_relative_paths(entries[offset:end], path)

    patch_tree_env(
        monkeypatch,
        fs,
        fake_tree_directory,
        is_accessible=lambda uri, _ctx: "/hidden-" not in uri,
    )
    ctx = _default_ctx()

    limited = await fs.tree("viking://resources", offset=1, node_limit=2, ctx=ctx)
    assert [entry["name"] for entry in limited] == ["first.md", "second.md"]
    assert pages == [(0, 256), (256, 256)]
    pages.clear()

    unbounded = await fs.tree("viking://resources", node_limit=None, ctx=ctx)
    assert [entry["name"] for entry in unbounded] == ["skip.md", "first.md", "second.md", "last.md"]
    assert pages == [(0, None)]


# ── _tree_original tests ──


@pytest.mark.asyncio
async def test_tree_original_structure(monkeypatch, fs):
    """PY-ORIG-001: Return structure contains expected fields."""
    entries = [
        make_entry(
            "/local/test_account/resources/a",
            "a",
            size=100,
            mode=0o644,
            is_dir=False,
            extra={"meta": {"Name": "s3fs", "Type": "s3"}},
        )
    ]
    patch_tree_env(monkeypatch, fs, entries)

    result = await fs.tree("viking://resources", output="original", ctx=_default_ctx())

    assert len(result) == 1
    e = result[0]
    assert e["name"] == "a"
    assert e["size"] == 100
    assert e["mode"] == 0o644
    assert e["modTime"] == "2026-01-01T00:00:00Z"
    assert e["isDir"] is False
    assert e["rel_path"] == "a"
    assert e["uri"] == "viking://resources/a"
    assert "abstract" not in e
    assert "overview" not in e

    assert e["meta"] == {"Name": "s3fs", "Type": "s3"}


@pytest.mark.asyncio
async def test_tree_preserves_order_and_only_enriches_accessible_entries(monkeypatch, fs):
    entries = [
        make_entry("/local/test_account/resources/sub", "sub", is_dir=True),
        make_entry(
            "/local/test_account/resources/sub/file.txt",
            "file.txt",
            size=100,
            mode=0o644,
            is_dir=False,
        ),
        make_entry("/local/test_account/resources/restricted", "restricted", is_dir=True),
        make_entry(
            "/local/test_account/resources/restricted/hidden.txt",
            "hidden.txt",
            is_dir=False,
        ),
    ]
    patch_tree_env(monkeypatch, fs, entries)

    async def acl_enabled(_account_id):
        return True

    fs.acl_manager = SimpleNamespace(is_enabled=acl_enabled)

    async def fake_permissions_many(uris, _ctx):
        return {uri: None if "/restricted" in uri else AclLevel.READ for uri in uris}

    monkeypatch.setattr(fs, "_permissions_many", fake_permissions_many)

    lookup_lock = AsyncMock(return_value=True)
    monkeypatch.setattr(fs, "_is_path_locked_async", lookup_lock)

    result = await fs.tree("viking://resources", extra_fields=["locked", "id"], ctx=_default_ctx())
    assert lookup_lock.await_count == 2
    assert [entry.get("isLocked") for entry in result] == [True, True, None]
    assert "id" in result[1]
    assert result[0]["name"] == "sub"
    assert result[0]["isDir"] is True
    assert result[0]["rel_path"] == "sub"
    assert result[1]["name"] == "file.txt"
    assert result[1]["rel_path"] == "sub/file.txt"
    assert result[2] == {
        "name": "restricted",
        "isDir": True,
        "rel_path": "restricted",
        "uri": "viking://resources/restricted",
        "access": "denied",
    }
    assert len(result) == 3


# ── tree agent output tests ──


@pytest.mark.asyncio
async def test_tree_agent_structure(monkeypatch, fs):
    """Agent defaults and explicit summary controls preserve the listing contract."""
    entries = [
        make_entry(
            "/local/test_account/resources/a",
            "a",
            size=100,
            is_dir=False,
            mod_time="2026-06-11T00:30:17+08:00",
        ),
        make_entry("/local/test_account/resources/sub", "sub", size=999, is_dir=True),
    ]
    patch_tree_env(monkeypatch, fs, entries)
    summary = AsyncMock(
        side_effect=lambda uri, field, ctx: "L0 summary" if field == "abstract" else "L1 overview"
    )
    monkeypatch.setattr(fs, "_read_directory_summary", summary)
    lookup = AsyncMock(return_value={"viking://resources/a": "File summary"})
    fs.vector_store = SimpleNamespace(get_l2_abstracts_by_uris=lookup)

    result = await fs.tree("viking://resources", output="agent", ctx=_default_ctx())

    assert result == [
        {
            "uri": "viking://resources/a",
            "size": 100,
            "isDir": False,
            "modTime": "2026-06-10T16:30:17.000Z",
            "rel_path": "a",
            "abstract": "File summary",
            "access": "manage",
        },
        {
            "uri": "viking://resources/sub",
            "size": 0,
            "isDir": True,
            "modTime": "2026-01-01T00:00:00.000Z",
            "rel_path": "sub",
            "abstract": "L0 summary",
            "access": "manage",
        },
    ]
    summary.assert_awaited_once_with("viking://resources/sub", "abstract", ctx=_default_ctx())
    lookup.assert_awaited_once_with(["viking://resources/a"], ctx=_default_ctx())
    summary.reset_mock()
    lookup.reset_mock()

    result = await fs.tree(
        "viking://resources",
        output="agent",
        include_abstract=False,
        include_overview=True,
        ctx=_default_ctx(),
    )

    assert all("abstract" not in entry for entry in result)
    assert [entry["overview"] for entry in result] == ["", "L1 overview"]
    summary.assert_awaited_once_with("viking://resources/sub", "overview", ctx=_default_ctx())
    lookup.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("output", ["original", "agent"])
@pytest.mark.parametrize(
    ("abs_limit", "expected"),
    [(0, ""), (2, ".."), (5, "Fi..."), (256, "File summary")],
)
async def test_listing_file_abstracts_respect_limits_and_access(
    monkeypatch, fs, output, abs_limit, expected
):
    entries = [
        {"uri": "viking://resources/docs", "isDir": True},
        {"uri": "viking://resources/a.md", "isDir": False},
        {"uri": "viking://resources/unindexed.md", "isDir": False},
        {"uri": "viking://resources/denied.md", "isDir": False, "access": "denied"},
        {"uri": "viking://resources/container", "isDir": True, "access": "container"},
        {"uri": "viking://resources/excluded.md", "isDir": False},
    ]
    entries = [{"access": "read", **entry} for entry in entries]
    ctx = RequestContext(
        user=UserIdentifier.the_default_user(),
        role=Role.GLOBAL,
        data_access=SimpleNamespace(operation=AclAction.READ),
    )
    monkeypatch.setattr(fs, "_is_accessible", lambda uri, _ctx: not uri.endswith("/excluded.md"))
    summary = AsyncMock(return_value="Directory summary")
    monkeypatch.setattr(fs, "_read_directory_summary", summary)
    lookup = AsyncMock(return_value={"viking://resources/a.md": "File summary"})
    fs.vector_store = SimpleNamespace(get_l2_abstracts_by_uris=lookup)

    result = await fs._finalize_listing_entries(
        entries,
        output,
        abs_limit,
        None,
        False,
        ctx=ctx,
        include_abstract=True,
        include_overview=True,
    )

    assert result[1]["abstract"] == expected
    assert result[2]["abstract"] == ""
    assert "abstract" not in result[3]
    assert "overview" not in result[3]
    assert result[4]["abstract"] == ""
    assert result[5]["abstract"] == ""
    assert all(result[index]["overview"] == "" for index in (1, 2, 4, 5))
    lookup.assert_awaited_once_with(
        ["viking://resources/a.md", "viking://resources/unindexed.md"], ctx=ctx
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("has_store", [False, True])
async def test_listing_file_abstracts_unavailable_preserves_entries(monkeypatch, fs, has_store):
    entry = {"uri": "viking://resources/a.md", "isDir": False, "size": 100}
    lookup = AsyncMock(side_effect=RuntimeError("vector index unavailable"))
    fs.vector_store = SimpleNamespace(get_l2_abstracts_by_uris=lookup) if has_store else None

    result = await fs._finalize_listing_entries(
        [entry], "original", 256, None, False, ctx=_default_ctx(), include_abstract=True
    )

    assert result == [{**entry, "abstract": ""}]
    if has_store:
        lookup.assert_awaited_once_with([entry["uri"]], ctx=_default_ctx())


@pytest.mark.asyncio
async def test_ls_agent_preserves_metadata_acl_and_summary_controls(monkeypatch, fs):
    async def fake_ls_entries(_path, **_kwargs):
        return [
            {
                "name": "a.md",
                "size": 100,
                "mode": 0o644,
                "modTime": "2026-06-11T00:30:17+08:00",
                "isDir": False,
            },
            {
                "name": "restricted",
                "size": 4096,
                "mode": 0o755,
                "modTime": "2026-06-11T00:30:18+08:00",
                "isDir": True,
            },
            {"name": "docs", "size": 4096, "mode": 0o755, "modTime": "", "isDir": True},
        ]

    monkeypatch.setattr(fs, "_uri_to_path", lambda _uri, **_kwargs: "/local/test_account/resources")
    monkeypatch.setattr(fs, "_ls_entries", fake_ls_entries)
    monkeypatch.setattr(fs, "_path_to_uri", _std_path_to_uri)
    monkeypatch.setattr(fs, "_is_accessible", lambda _uri, _ctx: True)
    monkeypatch.setattr(viking_fs_module, "datetime", _FixedDatetime)

    async def acl_enabled(_account_id):
        return True

    fs.acl_manager = SimpleNamespace(is_enabled=acl_enabled)

    async def fake_permissions_many(uris, _ctx):
        return {uri: None if uri.endswith("/restricted") else AclLevel.WRITE for uri in uris}

    monkeypatch.setattr(fs, "_permissions_many", fake_permissions_many)
    summary = AsyncMock(
        side_effect=lambda uri, field, ctx: "L0 summary" if field == "abstract" else "L1 overview"
    )
    monkeypatch.setattr(fs, "_read_directory_summary", summary)

    result = await fs.ls(
        "viking://resources",
        output="agent",
        abs_limit=256,
        show_all_hidden=False,
        ctx=_default_ctx(),
    )

    assert set(result[0].keys()) == {"uri", "size", "isDir", "modTime", "abstract", "access"}
    assert result[0]["access"] == "write"
    assert result[0]["modTime"] == "2026-06-10T16:30:17.000Z"
    assert result[1] == {
        "name": "restricted",
        "uri": "viking://resources/restricted",
        "isDir": True,
        "access": "denied",
    }
    assert result[2]["abstract"] == "L0 summary"
    summary.assert_awaited_once_with("viking://resources/docs", "abstract", ctx=_default_ctx())
    summary.reset_mock()

    result = await fs.ls(
        "viking://resources",
        output="agent",
        include_abstract=False,
        include_overview=True,
        ctx=_default_ctx(),
    )
    assert all("abstract" not in entry for entry in result)
    assert result[0]["overview"] == ""
    assert "overview" not in result[1]
    assert result[2]["overview"] == "L1 overview"
    summary.assert_awaited_once_with("viking://resources/docs", "overview", ctx=_default_ctx())


@pytest.mark.asyncio
async def test_tree_filters_and_paginates_before_summary_reads(monkeypatch, fs):
    """Only selected directories consume node slots and summary reads."""
    entries = [
        make_entry(f"/local/test_account/resources/{name}", is_dir=is_dir)
        for name, is_dir in [
            ("file-a.md", False),
            ("dir-a", True),
            ("dir-a/.abstract.md", False),
            ("dir-a/.overview.md", False),
            ("file-b.md", False),
            ("dir-b", True),
            ("dir-c", True),
            ("dir-d", True),
        ]
    ]

    async def fake_tree_directory(path, **kwargs):
        assert kwargs["show_hidden"] is True
        assert kwargs["level_limit"] == 2
        filtered = entries
        if kwargs.get("directories_only"):
            filtered = [entry for entry in entries if entry["info"]["isDir"]]
        offset = kwargs.get("offset", 0)
        limit = kwargs.get("node_limit")
        page = filtered[offset : offset + limit if limit is not None else None]
        return _with_query_relative_paths(page, path)

    patch_tree_env(monkeypatch, fs, fake_tree_directory)
    summary = AsyncMock(
        side_effect=lambda uri, field, ctx: "L0 summary" if field == "abstract" else "L1 overview"
    )
    monkeypatch.setattr(fs, "_read_directory_summary", summary)

    result = await fs.tree(
        "viking://resources",
        output="original",
        directories_only=True,
        show_all_hidden=True,
        offset=1,
        node_limit=2,
        level_limit=2,
        include_abstract=True,
        include_overview=True,
        abs_limit=5,
        overview_limit=7,
        ctx=_default_ctx(),
    )

    assert [entry["uri"] for entry in result] == [
        "viking://resources/dir-b",
        "viking://resources/dir-c",
    ]
    assert all(entry["isDir"] for entry in result)
    assert [(entry["abstract"], entry["overview"]) for entry in result] == [
        ("L0...", "L1 o..."),
        ("L0...", "L1 o..."),
    ]
    for field in ("abstract", "overview"):
        assert sorted(
            item.args[0] for item in summary.await_args_list if item.args[1] == field
        ) == [
            "viking://resources/dir-b",
            "viking://resources/dir-c",
        ]


@pytest.fixture
def indexed_tree(monkeypatch, fs):
    from contextlib import nullcontext

    from openviking.service.filesystem.service import FSService
    from openviking_cli.utils.config.tree_config import TreeConfig

    ctx = _default_ctx()
    root = "viking://resources/docs"
    records = [
        {"id": "root", "uri": root, "level": 0, "account_id": ctx.account_id},
        {"id": "readme", "uri": root + "/README.md", "level": 2, "account_id": ctx.account_id},
        {"id": "child1", "uri": root + "/empty", "level": 1, "account_id": ctx.account_id},
        {"id": "child0", "uri": root + "/empty", "level": 0, "account_id": ctx.account_id},
        {"id": "hidden", "uri": root + "/.hidden", "level": 2, "account_id": ctx.account_id},
    ]
    backend = SimpleNamespace(
        supports_indexed_tree=True,
        operation=nullcontext,
        strict_count=AsyncMock(return_value=len(records)),
        strict_query=AsyncMock(return_value=records),
    )
    monkeypatch.setattr(fs, "tree_config", TreeConfig(engine="auto"))
    store = SimpleNamespace(
        get_account_backend=AsyncMock(return_value=backend),
        get_indexed_tree_stats=AsyncMock(return_value={}),
    )
    monkeypatch.setattr(fs, "_get_vector_store", lambda: store)
    monkeypatch.setattr(fs, "_ensure_traversable", AsyncMock())
    physical = {
        fs._uri_to_path(uri, ctx=ctx): make_entry(fs._uri_to_path(uri, ctx=ctx), is_dir=is_dir)
        for uri, is_dir in [(root, True), (root + "/empty", True), (root + "/README.md", False)]
    }
    stat = AsyncMock(side_effect=lambda path, **_: dict(physical[path]["info"]))
    monkeypatch.setattr(fs._async_agfs, "stat", stat)
    disk_page = AsyncMock(
        return_value=[dict(physical[fs._uri_to_path(root + "/empty", ctx=ctx)], rel_path="empty")]
    )
    monkeypatch.setattr(fs._async_agfs, "tree_directory", disk_page)
    return SimpleNamespace(
        service=FSService(viking_fs=fs),
        ctx=ctx,
        root=root,
        backend=backend,
        store=store,
        records=records,
        disk_page=disk_page,
        stat=stat,
    )


@pytest.mark.asyncio
async def test_indexed_tree_uses_tree_order_and_paginates_nodes(indexed_tree):
    case = indexed_tree
    first = await case.service.tree(case.root, case.ctx, level_limit=1, node_limit=1)
    second = await case.service.tree(case.root, case.ctx, level_limit=1, node_limit=1, offset=1)

    assert [(item["rel_path"], item["isDir"]) for item in first.entries] == [("empty", True)]
    assert first.has_more
    assert [(item["rel_path"], item["isDir"]) for item in second.entries] == [("README.md", False)]
    assert not second.has_more
    case.disk_page.assert_not_awaited()
    assert case.store.get_account_backend.await_args.args == (case.ctx.account_id,)
    assert case.backend.strict_count.await_count == 4
    assert case.backend.strict_query.await_args.kwargs["filter"] == And(
        [Eq("account_id", case.ctx.account_id), PathScope("uri", case.root, depth=1)]
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(("total", "limit"), [(100, 20), (150, 120)])
async def test_indexed_tree_batches_only_visible_page_and_lookahead(indexed_tree, fs, total, limit):
    case = indexed_tree
    files = [dict(case.records[1], uri=f"{case.root}/{i:03}.md", id=str(i)) for i in range(total)]
    case.backend.strict_query.return_value = [case.records[0], *files]
    case.backend.strict_count.return_value = total + 1
    batches = []

    # Exercise the real metadata reader. Reverse the results to distinguish indexed
    # record order from the page order, and omit any physical entries for these files.
    async def query(*, filter, limit, output_fields, **kwargs):
        requested = [item.value for item in filter.conds[1].conds]
        assert filter == And(
            [Eq("account_id", case.ctx.account_id), Or([Eq("uri", u) for u in requested])]
        )
        batches.append(requested)
        assert limit == len(requested) <= 100
        assert set(output_fields) == {"uri", "level", "account_id", "description"}
        return [
            dict(
                row,
                description=json.dumps(
                    {
                        "tree_stat": {
                            "size": int(row["id"]),
                            "mode": 420,
                            "modTime": "2026-01-02T03:04:05Z",
                            "isDir": False,
                        }
                    }
                ),
            )
            for row in reversed(files)
            if row["uri"] in requested
        ]

    metadata = AsyncMock(side_effect=query)
    manager = SimpleNamespace(
        get_account_backend=AsyncMock(return_value=SimpleNamespace(strict_query=metadata))
    )
    case.store.get_indexed_tree_stats = partial(
        VikingVectorIndexBackend.get_indexed_tree_stats, manager
    )
    page = await case.service.tree(
        case.root, case.ctx, node_limit=limit, offset=10, output="original"
    )
    assert page.has_more
    assert [(item["uri"], item["size"]) for item in page.entries] == [
        (row["uri"], int(row["id"])) for row in files[10 : 10 + limit]
    ]
    assert [uri for batch in batches for uri in batch] == [
        row["uri"] for row in files[10 : 11 + limit]
    ]
    assert metadata.await_count == (limit + 100) // 100
    manager.get_account_backend.assert_awaited_once_with(case.ctx.account_id)
    assert case.backend.strict_query.await_args.kwargs["output_fields"] == [
        "id",
        "uri",
        "level",
        "account_id",
    ]
    case.stat.assert_awaited_once_with(fs._uri_to_path(case.root, ctx=case.ctx), bypass_cache=False)
    case.disk_page.assert_not_awaited()


@pytest.mark.asyncio
async def test_indexed_tree_stats_use_complete_directory_snapshot_and_stat_only_misses(
    indexed_tree, fs
):
    case = indexed_tree
    file, directory = case.records[1:3]
    directory_stat = {"size": 4096, "mode": 493, "modTime": "2026-01-03T00:00:00Z", "isDir": True}
    file_stat = dict(directory_stat, size=999, isDir=False)

    def row(base, snapshot, **changes):
        return dict(base, description=json.dumps({"tree_stat": snapshot}), **changes)

    # Complete L1 is usable without an L0 snapshot; neither sidecar size nor
    # a foreign/wrong-type/invalid/legacy record may supply physical file metadata.
    rows = [
        dict(case.records[3], description='{"file_info":{"size":12}}'),
        row(directory, directory_stat),
        row(file, file_stat, account_id="other"),
        row(file, file_stat, level=0),
        row(file, dict(file_stat, modTime="not a timestamp")),
        row(file, dict(file_stat, mode=None)),
        dict(file, description='{"file_info":{"size":999}}', updated_at="2026-01-03T00:00:00Z"),
    ]
    manager = SimpleNamespace(
        get_account_backend=AsyncMock(
            return_value=SimpleNamespace(strict_query=AsyncMock(return_value=rows))
        )
    )
    case.store.get_indexed_tree_stats = partial(
        VikingVectorIndexBackend.get_indexed_tree_stats, manager
    )
    page = await case.service.tree(case.root, case.ctx, output="original")
    assert [(e["rel_path"], e["size"]) for e in page.entries] == [("empty", 4096), ("README.md", 0)]
    assert page.entries[0]["mode"] == 493
    assert page.entries[0]["modTime"] == directory_stat["modTime"]
    assert [c.args[0] for c in case.stat.await_args_list] == [
        fs._uri_to_path(uri, ctx=case.ctx) for uri in (case.root, file["uri"])
    ]
    case.disk_page.assert_not_awaited()


@pytest.mark.asyncio
async def test_indexed_tree_stale_first_legacy_node_stops_remaining_stats(indexed_tree, fs):
    case = indexed_tree
    files = [dict(case.records[1], uri=f"{case.root}/{i:04}.md", id=str(i)) for i in range(1001)]
    case.backend.strict_count.return_value = len(files) + 1
    case.backend.strict_query.return_value = [case.records[0], *files]
    stat = case.stat.side_effect

    def stale_first(path, **kwargs):
        if path.endswith("0000.md"):
            raise FileNotFoundError(path)
        return stat(path, **kwargs)

    case.stat.side_effect = stale_first
    await case.service.tree(case.root, case.ctx, node_limit=1000)
    case.disk_page.assert_awaited_once()
    assert [c.args[0] for c in case.stat.await_args_list if c.args[0].endswith(".md")] == [
        fs._uri_to_path(files[0]["uri"], ctx=case.ctx)
    ]


@pytest.mark.asyncio
async def test_indexed_tree_metadata_lookup_error_does_not_launch_stat_fanout(indexed_tree):
    case = indexed_tree
    case.store.get_indexed_tree_stats.side_effect = TimeoutError("metadata unavailable")
    with pytest.raises(TimeoutError, match="metadata unavailable"):
        await case.service.tree(case.root, case.ctx)
    assert case.stat.await_count == 1  # root only
    case.disk_page.assert_not_awaited()


@pytest.mark.asyncio
async def test_indexed_tree_never_hydrates_denied_entries(indexed_tree, fs, monkeypatch):
    case = indexed_tree
    directory, file = (case.root + suffix for suffix in ("/empty", "/README.md"))
    monkeypatch.setattr(fs, "_acl_enabled", AsyncMock(return_value=True))
    monkeypatch.setattr(
        fs, "_permissions_many", AsyncMock(return_value={directory: None, file: AclLevel.READ})
    )
    page = await case.service.tree(case.root, case.ctx, output="original")
    case.store.get_indexed_tree_stats.assert_awaited_once_with({file: False}, ctx=case.ctx)
    assert page.entries[0]["access"] == "denied"
    assert "size" not in page.entries[0]
    assert not any(call.args[0].endswith("/empty") for call in case.stat.await_args_list)


@pytest.mark.asyncio
async def test_auto_tree_uses_agfs_without_indexed_tree_support(indexed_tree):
    indexed_tree.backend.supports_indexed_tree = False

    page = await indexed_tree.service.tree(indexed_tree.root, indexed_tree.ctx)

    assert [entry["rel_path"] for entry in page.entries] == ["empty"]
    indexed_tree.disk_page.assert_awaited_once()
    indexed_tree.backend.strict_count.assert_not_awaited()
    indexed_tree.backend.strict_query.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "overrides",
    [
        {"show_all_hidden": True},
        {"sort_by": "name"},
        {"sort_order": "desc"},
        {"node_limit": 0},
        {"level_limit": 0},
        {"uri": "viking://agent/docs"},
    ],
)
async def test_indexed_tree_skips_unsupported_requests(fs, monkeypatch, overrides):
    from openviking_cli.utils.config.tree_config import TreeConfig

    monkeypatch.setattr(fs, "tree_config", TreeConfig(engine="auto"))
    store = SimpleNamespace(get_account_backend=AsyncMock())
    monkeypatch.setattr(fs, "_get_vector_store", lambda: store)

    kwargs = {
        "uri": "viking://resources/docs",
        "level_limit": 1,
        "node_limit": 10,
        "show_all_hidden": False,
        "sort_by": None,
        "sort_order": "asc",
        "directories_only": False,
        "ctx": _default_ctx(),
    }
    kwargs.update(overrides)

    assert await read_indexed_tree(fs, **kwargs) is None
    store.get_account_backend.assert_not_called()


@pytest.mark.asyncio
async def test_indexed_tree_skips_delegated_access(fs, monkeypatch):
    from openviking_cli.utils.config.tree_config import TreeConfig

    monkeypatch.setattr(fs, "tree_config", TreeConfig(engine="auto"))
    store = SimpleNamespace(get_account_backend=AsyncMock())
    monkeypatch.setattr(fs, "_get_vector_store", lambda: store)
    ctx = RequestContext(
        user=UserIdentifier.the_default_user(),
        role=Role.GLOBAL,
        data_access=SimpleNamespace(operation=AclAction.READ),
    )

    assert await read_indexed_tree(
        fs,
        "viking://resources/docs",
        level_limit=1,
        node_limit=10,
        show_all_hidden=False,
        sort_by=None,
        sort_order="asc",
        directories_only=False,
        ctx=ctx,
    ) is None
    store.get_account_backend.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "problem", ["truncated", "foreign", "stale", "agfs_not_found", "http_404", "type_changed"]
)
async def test_indexed_tree_falls_back_before_returning_any_entries(indexed_tree, problem):
    case = indexed_tree
    if problem == "truncated":
        case.backend.strict_query.return_value = case.records[:-1]
    elif problem == "foreign":
        case.records[1]["account_id"] = "other"
    else:
        stat = case.stat.side_effect

        def stale_stat(path, **kwargs):
            if path.endswith("/README.md"):
                if problem == "type_changed":
                    return dict(stat(path, **kwargs), isDir=True)
                if problem == "agfs_not_found":
                    raise AGFSNotFoundError(path)
                if problem == "http_404":
                    raise AGFSHTTPError(path, status_code=404)
                raise FileNotFoundError(path)
            return stat(path, **kwargs)

        case.stat.side_effect = stale_stat

    page = await case.service.tree(case.root, case.ctx)
    assert [entry["rel_path"] for entry in page.entries] == ["empty"]
    case.disk_page.assert_awaited_once()


@pytest.mark.asyncio
async def test_indexed_tree_growth_preserves_has_more(indexed_tree, fs):
    case = indexed_tree
    # The bounded query still returns exactly its limit, missing the newly indexed file.
    case.backend.strict_count.side_effect = [2, 3]
    case.backend.strict_query.return_value = [case.records[0], case.records[2]]
    readme = make_entry(fs._uri_to_path(case.root + "/README.md", ctx=case.ctx), is_dir=False)
    case.disk_page.return_value = [
        *case.disk_page.return_value,
        dict(readme, rel_path="README.md"),
    ]

    page = await case.service.tree(case.root, case.ctx, node_limit=1)

    assert [entry["rel_path"] for entry in page.entries] == ["empty"]
    assert page.has_more
    case.disk_page.assert_awaited_once()


@pytest.mark.asyncio
async def test_indexed_tree_acl_error_is_not_retried(indexed_tree, fs, monkeypatch):
    case = indexed_tree
    permissions = AsyncMock(side_effect=TimeoutError("ACL unavailable"))
    monkeypatch.setattr(fs, "_permissions_many", permissions)

    with pytest.raises(TimeoutError, match="ACL unavailable"):
        await case.service.tree(case.root, case.ctx)

    permissions.assert_awaited_once()
    case.disk_page.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("error", [PermissionError("stat denied"), AGFSHTTPError("unavailable", 503)])
async def test_indexed_tree_stat_error_is_not_retried(indexed_tree, error):
    case = indexed_tree
    stat = case.stat.side_effect

    def failed_stat(path, **kwargs):
        if path.endswith("/README.md"):
            raise error
        return stat(path, **kwargs)

    case.stat.side_effect = failed_stat
    with pytest.raises(type(error)) as caught:
        await case.service.tree(case.root, case.ctx)

    assert caught.value is error
    case.disk_page.assert_not_awaited()


@pytest.mark.asyncio
async def test_indexed_tree_uses_internal_record_bound(indexed_tree, monkeypatch):
    monkeypatch.setattr(tree_module, "_MAX_INDEXED_TREE_RECORDS", 4)

    page = await indexed_tree.service.tree(indexed_tree.root, indexed_tree.ctx)

    assert [entry["rel_path"] for entry in page.entries] == ["empty"]
    indexed_tree.backend.strict_query.assert_not_awaited()
    indexed_tree.disk_page.assert_awaited_once()


@pytest.mark.asyncio
async def test_indexed_tree_small_build_runs_off_loop_without_large_slot(indexed_tree, monkeypatch):
    case = indexed_tree
    build = tree_module._to_tree_candidates
    worker_ids = []

    def record_thread(*args):
        worker_ids.append(threading.get_ident())
        return build(*args)

    monkeypatch.setattr(tree_module, "_to_tree_candidates", record_thread)
    async with tree_module._LARGE_TREE_SLOT:
        page = await asyncio.wait_for(case.service.tree(case.root, case.ctx, node_limit=1), 5)

    assert len(worker_ids) == 1 and worker_ids[0] != threading.get_ident()
    assert [e["rel_path"] for e in page.entries] == ["empty"]
    assert page.has_more
    case.disk_page.assert_not_awaited()


@pytest.mark.asyncio
async def test_indexed_tree_cancelled_build_holds_slot_before_next_query(indexed_tree, monkeypatch):
    case = indexed_tree
    # Exercise large-scan admission with the real page fixture, including the lookahead node.
    monkeypatch.setattr(tree_module, "_LARGE_INDEXED_TREE_RECORDS", len(case.records))
    loop = asyncio.get_running_loop()
    building, counted = asyncio.Event(), asyncio.Event()
    finish = threading.Event()
    build = tree_module._to_tree_candidates

    def pause_build(*args):
        loop.call_soon_threadsafe(building.set)
        assert finish.wait(5)
        return build(*args)

    def count(**kwargs):
        counted.set()
        return len(case.records)

    monkeypatch.setattr(tree_module, "_to_tree_candidates", pause_build)
    first = asyncio.create_task(case.service.tree(case.root, case.ctx, node_limit=1))
    tasks = [first]
    try:
        await asyncio.wait_for(building.wait(), 5)
        first.cancel()
        case.backend.strict_count.side_effect = count
        second = asyncio.create_task(case.service.tree(case.root, case.ctx, node_limit=1))
        tasks.append(second)
        await asyncio.wait_for(counted.wait(), 5)
        # The loop served the second request's count while the first worker was still busy.
        assert not first.done()
        case.backend.strict_query.assert_awaited_once()
    finally:
        finish.set()
        await asyncio.wait_for(asyncio.gather(*tasks, return_exceptions=True), 5)

    assert first.cancelled()
    page = second.result()
    assert [e["rel_path"] for e in page.entries] == ["empty"]
    assert page.has_more
    assert case.backend.strict_query.await_count == 2
    case.disk_page.assert_not_awaited()
