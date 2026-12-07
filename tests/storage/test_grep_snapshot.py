# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

import sqlite3
from pathlib import Path
from unittest.mock import AsyncMock

import pytest

from openviking.server.identity import RequestContext, Role
from openviking.storage.grep_snapshot import build
from openviking.storage.viking_fs import VikingFS
from openviking.utils.agfs_utils import RagfsBindingConfig, create_agfs_client
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config.agfs_config import AGFSConfig, GrepSnapshotConfig


@pytest.fixture
def snapshot(tmp_path):
    source = tmp_path / "source"
    (source / "sub").mkdir(parents=True)
    (source / "1.md").write_bytes("header\r\nMiſsing 12 abc   \r\nfooter".encode())
    (source / "sub" / "2.md").write_text("abc 2\nabc 3\n")
    (source / ".abstract.md").write_text("hidden abc")
    (source / "binary").write_bytes(b"abc\0")
    (source / "link").symlink_to(tmp_path)
    archive = tmp_path / "snapshot.sqlite"
    build(source, archive)
    return archive


def mount(workspace: Path, file: Path, mode: str):
    return create_agfs_client(
        RagfsBindingConfig(
            agfs=AGFSConfig(
                path=str(workspace),
                backend="local",
                grep_snapshot={
                    "account": "test",
                    "resource": "books",
                    "file": str(file),
                    "mode": mode,
                },
            )
        )
    )


def test_ordered_scan_and_pruning(snapshot, tmp_path):
    scan = mount(tmp_path / "a", snapshot, "scan")
    pace = mount(tmp_path / "b", snapshot, "pace")
    root = "/local/test/resources/books"
    for options in (
        {},
        {"node_limit": 1},
        {"node_limit": 0},
        {"level_limit": 1},
        {"exclude_path": root + "/sub"},
        {"before_context": 1, "after_context": 1},
    ):
        for pattern in ("abc", "Missing.*abc", "^header|abc", "no-such-text", "12", "a.c"):
            kw = {"recursive": True, "case_insensitive": True, **options}
            assert pace.grep(root, pattern, **kw) == scan.grep(root, pattern, **kw)
    hits = pace.grep(root, "abc", recursive=True)["matches"]
    assert [(h["file"], h["line"]) for h in hits] == [("1.md", 2), ("sub/2.md", 1), ("sub/2.md", 2)]
    assert hits[0]["content"].endswith("   ")
    assert pace.grep(root, "Missing", recursive=True, case_insensitive=True)["count"] == 1
    assert pace.grep(root + "/sub", "abc", recursive=True)["count"] == 2
    assert pace.grep(root + "/1.md", "abc")["matches"][0]["file"] == "."
    assert pace.read(root + "/.abstract.md") == b"hidden abc"
    assert not any(row["name"] == "link" for row in pace.ls(root))


def test_immutable_generation(snapshot, tmp_path):
    client = mount(tmp_path / "workspace", snapshot, "pace")
    root = "/local/test/resources/books"
    with pytest.raises(Exception, match="read-only"):
        client.mkdir(root + "/new")
    with pytest.raises(FileExistsError):
        build(tmp_path / "source", snapshot)
    replacement = tmp_path / "new.sqlite"
    build(tmp_path / "source", replacement)
    replacement.replace(snapshot)
    with pytest.raises(Exception, match="remount"):
        client.grep(root, "abc", recursive=True)


@pytest.mark.asyncio
async def test_vikingfs_resource_and_parent(snapshot, tmp_path):
    config = GrepSnapshotConfig(account="test", resource="books", file=str(snapshot))
    fs = VikingFS(agfs=mount(tmp_path / "workspace", snapshot, "pace"), grep_snapshot=config)
    ctx = RequestContext(user=UserIdentifier("test", "reader"), role=Role.ROOT)
    for scope in ("viking://resources/books", "viking://resources"):
        result = await fs.grep(scope, "abc [23]", ctx=ctx, node_limit=10, force_fs=True)
        assert [(m["uri"], m["line"]) for m in result["matches"]] == [
            ("viking://resources/books/sub/2.md", 1),
            ("viking://resources/books/sub/2.md", 2),
        ]

    excluded = await fs.grep(
        "viking://resources/books", "abc", exclude_uri="viking://resources", ctx=ctx, force_fs=True
    )
    assert excluded["matches"] == []


@pytest.mark.asyncio
async def test_native_snapshot_filters_capped_matches(snapshot, tmp_path, monkeypatch):
    config = GrepSnapshotConfig(account="test", resource="books", file=str(snapshot))
    fs = VikingFS(agfs=mount(tmp_path / "workspace", snapshot, "pace"), grep_snapshot=config)
    ctx = RequestContext(user=UserIdentifier("test", "reader"), role=Role.USER)
    denied = "viking://resources/books/1.md"
    access = AsyncMock(return_value={denied: False})
    monkeypatch.setattr(fs, "_can_access_many", access)
    result = await fs._grep_fs("viking://resources/books", "abc", None, False, 1, 10, ctx)
    access.assert_awaited_once_with([denied], ctx)
    assert result["matches"] == []
    assert result["limit_reached"]


def test_order_across_batches(snapshot, tmp_path):
    # Sparse row IDs place the final match beyond the first batch.
    with sqlite3.connect(snapshot) as db:
        db.execute("INSERT INTO nodes VALUES(4100, '/z', '/', 'z', 0, 0, ?)", (b"abc",))
        db.execute("INSERT INTO grams(rowid,terms) VALUES(4100,'abc')")
    root = "/local/test/resources/books"
    for mode in ("scan", "pace"):
        client = mount(tmp_path / mode, snapshot, mode)
        hits = client.grep(root, "abc", recursive=True, node_limit=4)["matches"]
        assert [h["file"] for h in hits] == ["1.md", "sub/2.md", "sub/2.md", "z"]
        with pytest.raises(Exception, match="Invalid regex"):
            client.grep(root, "[")


def test_mount_preserves_existing_resource(snapshot, tmp_path):
    workspace = tmp_path / "workspace"
    live = workspace / "viking/test/resources/books/live.md"
    live.parent.mkdir(parents=True)
    live.write_text("original")
    with pytest.raises(ValueError, match="empty local resource"):
        mount(workspace, snapshot, "pace")
    assert live.read_text() == "original"


@pytest.mark.asyncio
async def test_parent_delegates_snapshot_in_order_and_shares_cap(snapshot, tmp_path, monkeypatch):
    workspace = tmp_path / "workspace"
    config = GrepSnapshotConfig(account="test", resource="books", file=str(snapshot))
    fs = VikingFS(agfs=mount(workspace, snapshot, "pace"), grep_snapshot=config)
    ctx = RequestContext(user=UserIdentifier("test", "reader"), role=Role.USER)
    parent = "viking://resources"
    books = parent + "/books"
    for resource in ("aardvark", "zebra"):
        file = workspace / f"viking/test/resources/{resource}/live.md"
        file.parent.mkdir()
        file.write_text("abc")

    real_ls = fs.ls

    async def list_live(uri, **kwargs):
        assert not uri.startswith(books), "parent grep enumerated the snapshot"
        return await real_ls(uri, **kwargs)

    monkeypatch.setattr(fs, "ls", list_live)
    expected = [
        (parent + "/aardvark/live.md", 1),
        (books + "/1.md", 2),
        (books + "/sub/2.md", 1),
        (books + "/sub/2.md", 2),
        (parent + "/zebra/live.md", 1),
    ]

    async def query(scope=parent, **kwargs):
        result = await fs.grep(scope, "abc", ctx=ctx, force_fs=True, **kwargs)
        return [(m["uri"], m["line"]) for m in result["matches"]]

    native = AsyncMock(wraps=fs._async_agfs.grep)
    monkeypatch.setattr(fs._async_agfs, "grep", native)
    assert await query(node_limit=1) == expected[:1]
    native.assert_not_awaited()
    assert await query() == expected
    assert native.await_count == 1
    assert await query(level_limit=None) == expected
    assert await query(node_limit=3) == expected[:3]
    assert await query(level_limit=0) == []
    assert await query(level_limit=1) == [expected[i] for i in (0, 1, 4)]
    assert await query(exclude_uri=books) == [expected[0], expected[-1]]
    assert await query(exclude_uri=books + "/sub") == [expected[i] for i in (0, 1, 4)]
    assert await query([books + "/sub", parent], node_limit=4) == [
        expected[i] for i in (2, 3, 0, 1)
    ]


@pytest.mark.asyncio
async def test_parent_acl_filters_denied_subtree_before_cap(snapshot, tmp_path, monkeypatch):
    from openviking.storage.acl import AclEntry, AclLevel, AclMode, DirectAcl, EffectiveAcl

    config = GrepSnapshotConfig(account="test", resource="books", file=str(snapshot))
    fs = VikingFS(agfs=mount(tmp_path / "workspace", snapshot, "pace"), grep_snapshot=config)
    ctx = RequestContext(user=UserIdentifier("test", "reader"), role=Role.USER)
    denied = "viking://resources/books/sub"

    readable = EffectiveAcl(
        AclMode.RESTRICTED,
        DirectAcl.from_entries([AclEntry("user:reader", AclLevel.READ)]),
        DirectAcl(),
    )
    restricted = EffectiveAcl(AclMode.RESTRICTED, DirectAcl(), DirectAcl())

    async def resolve(uris, ctx):
        return {
            u: restricted if u == denied or u.startswith(denied + "/") else readable for u in uris
        }

    fs.acl_manager = AsyncMock()
    fs.acl_manager.is_enabled.return_value = True
    fs.acl_manager.resolve_many.side_effect = resolve
    monkeypatch.setattr(fs._async_agfs, "grep", AsyncMock(side_effect=AssertionError))
    result = await fs.grep("viking://resources", "abc", ctx=ctx, force_fs=True, node_limit=1)
    assert [(m["uri"], m["line"]) for m in result["matches"]] == [
        ("viking://resources/books/1.md", 2)
    ]


@pytest.mark.asyncio
async def test_parent_projects_content_before_matching(snapshot, tmp_path, monkeypatch):
    config = GrepSnapshotConfig(account="test", resource="books", file=str(snapshot))
    fs = VikingFS(agfs=mount(tmp_path / "workspace", snapshot, "pace"), grep_snapshot=config)
    ctx = RequestContext(user=UserIdentifier("test", "reader"), role=Role.USER)
    monkeypatch.setattr(fs._async_agfs, "grep", AsyncMock(side_effect=AssertionError))
    visible = "viking://resources/books/sub/2.md"
    result = await fs.grep(
        "viking://resources",
        "projected",
        ctx=ctx,
        force_fs=True,
        node_limit=1,
        content_transform=lambda text, uri: "projected" if uri == visible else "",
    )
    assert [(m["uri"], m["content"]) for m in result["matches"]] == [(visible, "projected")]
