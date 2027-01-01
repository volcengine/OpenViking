"""End-to-end tests for VikingFS git commit/restore/show/log Python layer.

These exercise the full path: VikingFS.commit -> AsyncAGFSClient -> Rust
RAGFSBindingClient -> GitService, plus URI<->tree-path conversion and the
double-encryption invariant called out in the design doc.
"""

from __future__ import annotations

import asyncio
import shutil
import tempfile
from pathlib import Path
from typing import Tuple
from unittest.mock import AsyncMock, Mock

import pytest

from openviking.pyagfs.exceptions import (
    AGFSInvalidOperationError,
    AGFSNotFoundError,
    AGFSNotSupportedError,
)
from openviking.server.identity import RequestContext, Role
from openviking.service.task.store_file import FileTaskWorkStore
from openviking.service.task.work_index import get_task_context
from openviking.storage.viking_fs import VikingFS
from openviking_cli.exceptions import NotFoundError
from openviking_cli.session.user_id import UserIdentifier
from tests.test_task_tracker import _FakeAgfs

# ----------------------------- helpers -----------------------------


def _make_ctx(account: str = "acct_t", user: str = "user1") -> RequestContext:
    return RequestContext(user=UserIdentifier(account, user), role=Role.ROOT)


def _write_workspace(tmp_root: Path, provider: str = "sqlite") -> Tuple[Path, Path]:
    """Lay out an fs/ dir for localfs and a git/ dir for git objects; return
    (config_path, localfs_root)."""
    fs_root = tmp_root / "fs"
    git_root = tmp_root / "git"
    fs_root.mkdir(parents=True, exist_ok=True)
    git_root.mkdir(parents=True, exist_ok=True)
    cfg = tmp_root / "ragfs.toml"
    cfg.write_text(
        f"""
[git]
enabled = true
backend = "local"
default_branch = "main"
author_name = "test-bot"
author_email = "test@example.com"

[git.local]
base_dir = "{git_root}"

[git.snapshot.log]
provider = "{provider}"

[git.snapshot.log.sqlite]
path = "{tmp_root / "snapshot-log.db"}"
"""
    )
    return cfg, fs_root


# ----------------------------- fixtures -----------------------------


@pytest.fixture
def workspace():
    root = Path(tempfile.mkdtemp(prefix="ov-vfs-git-"))
    try:
        yield root
    finally:
        shutil.rmtree(root, ignore_errors=True)


@pytest.fixture
def vfs(workspace, ragfs_client_type, request):
    cfg, fs_root = _write_workspace(workspace, getattr(request, "param", "sqlite"))
    client = ragfs_client_type(git_config_path=str(cfg))
    try:
        client.mount("localfs", "/local", {"local_dir": str(fs_root)})
        yield VikingFS(agfs=client)
    finally:
        client.close()


@pytest.fixture
def vfs_disabled(workspace, ragfs_client_type):
    cfg = workspace / "ragfs.toml"
    cfg.write_text(
        """
[git]
enabled = false
"""
    )
    fs_root = workspace / "fs"
    fs_root.mkdir()
    client = ragfs_client_type(git_config_path=str(cfg))
    try:
        client.mount("localfs", "/local", {"local_dir": str(fs_root)})
        yield VikingFS(agfs=client)
    finally:
        client.close()


@pytest.mark.asyncio
class TestCommitShowLog:
    async def test_commit_then_show_roundtrip(self, vfs):
        ctx = _make_ctx()
        await vfs.write_file("viking://resources/proj/docs/a.md", b"hello", ctx=ctx)
        resp = await vfs.commit(
            message="initial",
            paths=["viking://resources/proj/"],
            ctx=ctx,
        )
        assert resp["result"] == "created"
        assert resp["changed"] == 1
        assert len(resp["commit_oid"]) == 40

        # show with path -> bytes
        body = await vfs.show("main", path="viking://resources/proj/docs/a.md", ctx=ctx)
        assert body == b"hello"
        raw = await vfs.show_blob_raw(
            resp["commit_oid"], path="viking://resources/proj/docs/a.md", ctx=ctx
        )
        assert raw["bytes"] == body
        assert raw["size"] == len(body)
        assert len(raw["oid"]) == 40

        # show without path -> commit metadata
        meta = await vfs.show("main", ctx=ctx)
        assert meta["message"].startswith("initial")
        assert meta["oid"] == resp["commit_oid"]
        assert meta["parents"] == []
        assert meta["author"]["name"] == "viking-bot"

    async def test_commit_with_paths_none_enumerates_account(self, vfs):
        ctx = _make_ctx(account="acct_full")
        await vfs.write_file("viking://resources/a.md", b"a", ctx=ctx)
        await vfs.write_file("viking://resources/b.md", b"b", ctx=ctx)
        resp = await vfs.commit(message="all", ctx=ctx)
        assert resp["result"] == "created"
        assert resp["changed"] == 2

    async def test_log_walks_parent_chain(self, vfs):
        ctx = _make_ctx(account="acct_log")
        await vfs.write_file("viking://resources/a.md", b"v1", ctx=ctx)
        c1 = await vfs.commit(message="c1", paths=["viking://resources/a.md"], ctx=ctx)
        await vfs.write_file("viking://resources/a.md", b"v2", ctx=ctx)
        c2 = await vfs.commit(message="c2", paths=["viking://resources/a.md"], ctx=ctx)
        await vfs.write_file("viking://resources/a.md", b"v3", ctx=ctx)
        c3 = await vfs.commit(message="c3", paths=["viking://resources/a.md"], ctx=ctx)

        history = await vfs.log(limit=10, ctx=ctx)
        oids = [h["oid"] for h in history]
        assert oids == [c3["commit_oid"], c2["commit_oid"], c1["commit_oid"]]

        limited = await vfs.log(limit=2, ctx=ctx)
        assert [h["oid"] for h in limited] == [c3["commit_oid"], c2["commit_oid"]]

    async def test_log_filters_files_directories_and_deletions(self, vfs):
        ctx = _make_ctx(account="acct_log_paths")
        target = "viking://resources/proj/a.md"
        project = "viking://resources/proj"

        await vfs.write_file(target, b"v1", ctx=ctx)
        added = await vfs.commit(message="add target", paths=[target], ctx=ctx)

        unrelated_path = "viking://resources/other.md"
        await vfs.write_file(unrelated_path, b"other", ctx=ctx)
        await vfs.commit(
            message="unrelated",
            paths=[unrelated_path],
            ctx=ctx,
        )

        sibling = "viking://resources/proj/nested/b.md"
        await vfs.write_file(sibling, b"sibling", ctx=ctx)
        directory_changed = await vfs.commit(
            message="change project directory",
            paths=[sibling],
            ctx=ctx,
        )

        await vfs.rm(target, ctx=ctx)
        deleted = await vfs.commit(message="delete target", paths=[target], ctx=ctx)

        file_history = await vfs.log(paths=[target], limit=2, ctx=ctx)
        assert [entry["oid"] for entry in file_history] == [
            deleted["commit_oid"],
            added["commit_oid"],
        ]

        directory_history = await vfs.log(paths=[project], limit=10, ctx=ctx)
        assert [entry["oid"] for entry in directory_history] == [
            deleted["commit_oid"],
            directory_changed["commit_oid"],
            added["commit_oid"],
        ]

    @pytest.mark.parametrize("vfs", ["sqlite", "none"], indirect=True)
    async def test_log_matches_shortened_utf8_filename(self, vfs):
        ctx = _make_ctx(account="acct_long_filename")
        project = "viking://resources/proj"
        prefix = "文" * 85
        target = f"{project}/{prefix}a.md"
        sibling = f"{project}/{prefix}b.md"

        await vfs.write_file(target, b"v1", ctx=ctx)
        added = await vfs.commit(message="add target", paths=[project], ctx=ctx)
        await vfs.write_file(sibling, b"other", ctx=ctx)
        other = await vfs.commit(message="add sibling", paths=[project], ctx=ctx)
        history = await vfs.log(paths=[target], limit=3, ctx=ctx)
        assert [entry["oid"] for entry in history] == [added["commit_oid"]]

        await vfs.write_file(target, b"v2", ctx=ctx)
        updated = await vfs.commit(message="update target", paths=[target], ctx=ctx)
        assert updated["changed"] == 1
        history = await vfs.log(paths=[target], limit=3, ctx=ctx)
        assert [entry["oid"] for entry in history] == [updated["commit_oid"], added["commit_oid"]]
        directory = await vfs.log(paths=[project], limit=3, ctx=ctx)
        assert [entry["oid"] for entry in directory] == [
            updated["commit_oid"],
            other["commit_oid"],
            added["commit_oid"],
        ]

    async def test_log_rejects_too_many_unique_paths(self, vfs):
        ctx = _make_ctx(account="acct_log_path_budget")
        paths = [f"viking://resources/path-{index}.md" for index in range(33)]

        with pytest.raises(AGFSInvalidOperationError, match="too many log filter paths"):
            await vfs.log(paths=paths, limit=1, ctx=ctx)

    async def test_log_rejects_path_deeper_than_64_components(self, vfs):
        ctx = _make_ctx(account="acct_log_depth_budget")
        path = "viking://" + "/".join(["resources", *(["nested"] * 64)])

        with pytest.raises(AGFSInvalidOperationError, match="has depth 65"):
            await vfs.log(paths=[path], limit=1, ctx=ctx)

    async def test_show_missing_branch_raises(self, vfs):
        ctx = _make_ctx(account="acct_missing")
        with pytest.raises(AGFSNotFoundError):
            await vfs.show("main", ctx=ctx)


# =========================================================================
# 3. restore
# =========================================================================


@pytest.mark.asyncio
class TestRestore:
    async def test_restore_reverts_file_and_advances_head(self, vfs):
        ctx = _make_ctx(account="acct_r")
        await vfs.write_file("viking://resources/proj/a.md", b"v1", ctx=ctx)
        c1 = await vfs.commit(message="v1", paths=["viking://resources/proj/a.md"], ctx=ctx)

        await vfs.write_file("viking://resources/proj/a.md", b"v2", ctx=ctx)
        c2 = await vfs.commit(message="v2", paths=["viking://resources/proj/a.md"], ctx=ctx)

        result = await vfs.restore(
            project_dir="viking://resources/proj",
            source_commit=c1["commit_oid"],
            ctx=ctx,
        )
        assert result["result"] == "applied"
        assert result["source_commit"] == c1["commit_oid"]
        assert result["parent_commit"] == c2["commit_oid"]
        assert result["new_commit_oid"] != c2["commit_oid"]
        assert "resources/proj/a.md" in result["written_paths"]

        # File reverted via VFS
        body = await vfs.read("viking://resources/proj/a.md", ctx=ctx)
        assert body == b"v1"

        # HEAD moved forward (NOT back to c1)
        head = await vfs.show("main", ctx=ctx)
        assert head["oid"] == result["new_commit_oid"]
        assert head["parents"] == [c2["commit_oid"]]

    async def test_restore_dry_run_does_not_mutate(self, vfs):
        ctx = _make_ctx(account="acct_dry")
        await vfs.write_file("viking://resources/proj/a.md", b"v1", ctx=ctx)
        c1 = await vfs.commit(message="v1", paths=["viking://resources/proj/a.md"], ctx=ctx)
        await vfs.write_file("viking://resources/proj/a.md", b"v2", ctx=ctx)
        await vfs.commit(message="v2", paths=["viking://resources/proj/a.md"], ctx=ctx)

        result = await vfs.restore(
            project_dir="viking://resources/proj",
            source_commit=c1["commit_oid"],
            dry_run=True,
            ctx=ctx,
        )
        assert result["result"] == "dry_run"
        assert any(item["path"] == "a.md" for item in result["diff"]["to_write"])

        body = await vfs.read("viking://resources/proj/a.md", ctx=ctx)
        assert body == b"v2"

    async def test_snapshot_rejects_internal_scopes_and_explicit_account_root(self, vfs):
        ctx = _make_ctx(account="acct_inv")
        for scope in ("temp", "queue", "upload"):
            uri = f"viking://{scope}/untracked"
            with pytest.raises(ValueError, match=f"rejects internal scope/segment '{scope}'"):
                await vfs.commit(message="internal data", paths=[uri], ctx=ctx)

        with pytest.raises(ValueError, match="cannot be the account root"):
            await vfs.commit(message="root", paths=["viking://"], ctx=ctx)

        with pytest.raises(ValueError, match="rejects internal scope/segment 'temp'"):
            await vfs.restore(project_dir="viking://temp/xx", source_commit="main", ctx=ctx)

        with pytest.raises(AGFSNotFoundError):
            await vfs.show("main", ctx=ctx)


# =========================================================================
# 4. Cross-scope atomicity (resources + user in one commit)
# =========================================================================


@pytest.mark.asyncio
async def test_cross_scope_atomic_commit_and_restore(vfs):
    ctx = _make_ctx(account="acct_cross")
    # Two files in distinct scopes (``user`` is a real writable scope; the
    # virtual ``session``/``agent`` scopes are not directly writable).
    await vfs.write_file("viking://resources/a.md", b"R1", ctx=ctx)
    await vfs.write_file("viking://user/notes/b.py", b"S1", ctx=ctx)
    c1 = await vfs.commit(
        message="initial",
        paths=["viking://resources/a.md", "viking://user/notes/b.py"],
        ctx=ctx,
    )
    assert c1["result"] == "created"
    assert c1["changed"] == 2

    # Both files modified
    await vfs.write_file("viking://resources/a.md", b"R2", ctx=ctx)
    await vfs.write_file("viking://user/notes/b.py", b"S2", ctx=ctx)
    await vfs.commit(
        message="v2",
        paths=["viking://resources/a.md", "viking://user/notes/b.py"],
        ctx=ctx,
    )

    # Restore only the resources scope to c1; user scope must remain at v2
    await vfs.restore(
        project_dir="viking://resources",
        source_commit=c1["commit_oid"],
        ctx=ctx,
    )
    assert await vfs.read("viking://resources/a.md", ctx=ctx) == b"R1"
    assert await vfs.read("viking://user/notes/b.py", ctx=ctx) == b"S2"

    # Restore the user scope too -> both back to c1
    await vfs.restore(
        project_dir="viking://user/notes",
        source_commit=c1["commit_oid"],
        ctx=ctx,
    )
    assert await vfs.read("viking://resources/a.md", ctx=ctx) == b"R1"
    assert await vfs.read("viking://user/notes/b.py", ctx=ctx) == b"S1"


# =========================================================================
# 5. Derived summaries are excluded from snapshots
# =========================================================================


@pytest.mark.asyncio
async def test_derived_files_excluded_from_snapshot(vfs):
    ctx = _make_ctx(account="acct_derived")
    uri = "viking://resources/x.md"
    summary = "viking://resources/x.md.abstract.md"
    await vfs.write_file(uri, b"source-v1", ctx=ctx)
    await vfs.write_file(summary, b"abstract-v1", ctx=ctx)
    c1 = await vfs.commit(message="v1", ctx=ctx)
    assert c1["result"] == "created"
    assert c1["changed"] == 1
    with pytest.raises(AGFSNotFoundError):
        await vfs.show("main", path=summary, ctx=ctx)

    await vfs.write_file(summary, b"abstract-v2", ctx=ctx)
    assert (await vfs.commit(message="derived only", paths=[summary], ctx=ctx))["result"] == "noop"
    await vfs.write_file(uri, b"source-v2", ctx=ctx)
    await vfs.commit(message="v2", ctx=ctx)

    await vfs.restore(project_dir="viking://resources", source_commit=c1["commit_oid"], ctx=ctx)
    assert await vfs.read(uri, ctx=ctx) == b"source-v1"
    assert await vfs.read(summary, ctx=ctx) == b"abstract-v2"


# =========================================================================
# 6. Account isolation
# =========================================================================


@pytest.mark.asyncio
async def test_account_isolation_show_misses_other_account(vfs):
    ctx_a = _make_ctx(account="acct_iso_a")
    ctx_b = _make_ctx(account="acct_iso_b")
    await vfs.write_file("viking://resources/a.md", b"a", ctx=ctx_a)
    await vfs.commit(message="m", paths=["viking://resources/a.md"], ctx=ctx_a)

    with pytest.raises(AGFSNotFoundError):
        await vfs.show("main", ctx=ctx_b)


@pytest.mark.asyncio
async def test_remove_account_drops_only_its_snapshot_storage(vfs):
    ctx_a, ctx_b = _make_ctx(account="acct_rm_a"), _make_ctx(account="acct_rm_b")
    for ctx, name in ((ctx_a, "a"), (ctx_b, "b")):
        await vfs.write_file(f"viking://resources/{name}.md", name.encode(), ctx=ctx)
        await vfs.commit(message="m", paths=[f"viking://resources/{name}.md"], ctx=ctx)

    await vfs._async_agfs.run("git_remove_account", account="acct_rm_a")

    with pytest.raises(AGFSNotFoundError):
        await vfs.show("main", ctx=ctx_a)
    await vfs.show("main", ctx=ctx_b)


# =========================================================================
# 7. Double-encryption end-to-end (the §3.1 invariant)
# =========================================================================


@pytest.fixture
def vfs_encrypted(workspace, ragfs_client_type):
    cfg, fs_root = _write_workspace(workspace)
    client = ragfs_client_type(
        git_config_path=str(cfg),
        config={
            "service_name": "snapshot-test",
            "encryption": {"root_key": b"k" * 32, "provider_type": 1},
        },
    )
    client.mount("localfs", "/local", {"local_dir": str(fs_root)})
    try:
        yield VikingFS(agfs=client)
    finally:
        client.close()


@pytest.mark.asyncio
async def test_double_encryption_restore_preserves_plaintext(vfs_encrypted):
    """Restore through the encrypted backend under the outer tree lock;
    reads must return the original plaintext without double encryption.
    """
    ctx = _make_ctx(account="acct_enc")
    plaintext_v1 = b"top-secret-v1"
    plaintext_v2 = b"top-secret-v2"

    await vfs_encrypted.write_file("viking://resources/secret.md", plaintext_v1, ctx=ctx)
    c1 = await vfs_encrypted.commit(
        message="v1",
        paths=["viking://resources/secret.md"],
        ctx=ctx,
    )
    assert c1["result"] == "created"

    # Modify
    await vfs_encrypted.write_file("viking://resources/secret.md", plaintext_v2, ctx=ctx)
    await vfs_encrypted.commit(
        message="v2",
        paths=["viking://resources/secret.md"],
        ctx=ctx,
    )
    assert await vfs_encrypted.read("viking://resources/secret.md", ctx=ctx) == plaintext_v2

    # Restore
    result = await vfs_encrypted.restore(
        project_dir="viking://resources",
        source_commit=c1["commit_oid"],
        ctx=ctx,
    )
    assert result["result"] == "applied"
    assert "resources/secret.md" in result["written_paths"]

    # The critical assertion: read returns original plaintext, not garbled
    # double-encrypted bytes.
    restored = await vfs_encrypted.read("viking://resources/secret.md", ctx=ctx)
    assert restored == plaintext_v1


@pytest.mark.asyncio
async def test_encrypted_mv_file_reuses_outer_lock_handle(vfs_encrypted):
    ctx = _make_ctx(account="acct_enc")
    src_uri = "viking://resources/src.md"
    dst_uri = "viking://resources/dst.md"
    plaintext = b"top-secret-mv"

    await vfs_encrypted.write_file(src_uri, plaintext, ctx=ctx)

    await vfs_encrypted.mv(src_uri, dst_uri, ctx=ctx)

    with pytest.raises(NotFoundError):
        await vfs_encrypted.read(src_uri, ctx=ctx)

    moved = await vfs_encrypted.read(dst_uri, ctx=ctx)
    assert moved == plaintext


# =========================================================================
# 8. Feature disabled
# =========================================================================


@pytest.mark.asyncio
async def test_feature_disabled_raises_not_supported(vfs_disabled):
    ctx = _make_ctx()
    with pytest.raises(AGFSNotSupportedError):
        await vfs_disabled.commit(message="m", paths=["viking://resources/a.md"], ctx=ctx)
    with pytest.raises(AGFSNotSupportedError):
        await vfs_disabled.show("main", ctx=ctx)
    with pytest.raises(AGFSNotSupportedError):
        await vfs_disabled.restore(
            project_dir="viking://resources/proj",
            source_commit="main",
            ctx=ctx,
        )


# =========================================================================
# 9. Reindex redirect for derived files
# =========================================================================


def test_classify_restore_path(vfs):
    from openviking.core.context import ContextLevel

    # Directory-level markers -> (op, dir_uri, level)
    assert vfs._classify_restore_path("resources/proj/.abstract.md", deleted=False) == (
        "reindex_marker",
        "viking://resources/proj",
        ContextLevel.ABSTRACT,
    )
    assert vfs._classify_restore_path("resources/proj/.overview.md", deleted=False) == (
        "reindex_marker",
        "viking://resources/proj",
        ContextLevel.OVERVIEW,
    )
    assert vfs._classify_restore_path("resources/proj/.abstract.md", deleted=True) == (
        "delete",
        "viking://resources/proj",
        ContextLevel.ABSTRACT,
    )
    assert vfs._classify_restore_path("resources/proj/.overview.md", deleted=True) == (
        "delete",
        "viking://resources/proj",
        ContextLevel.OVERVIEW,
    )

    # .relations.json is an obsolete sidecar with no vector side-effect.
    assert vfs._classify_restore_path("resources/proj/.relations.json", deleted=False) is None
    assert vfs._classify_restore_path("resources/proj/.relations.json", deleted=True) is None

    # Per-file sidecars do NOT exist in production -> treated as ordinary source files
    assert vfs._classify_restore_path("resources/proj/x.md.abstract.md", deleted=False) == (
        "reindex_file",
        "viking://resources/proj/x.md.abstract.md",
        ContextLevel.DETAIL,
    )
    assert vfs._classify_restore_path("resources/proj/x.md.overview.md", deleted=True) == (
        "delete",
        "viking://resources/proj/x.md.overview.md",
        ContextLevel.DETAIL,
    )

    # Source files -> DETAIL reindex/delete
    assert vfs._classify_restore_path("resources/proj/x.md", deleted=False) == (
        "reindex_file",
        "viking://resources/proj/x.md",
        ContextLevel.DETAIL,
    )
    assert vfs._classify_restore_path("resources/proj/x.md", deleted=True) == (
        "delete",
        "viking://resources/proj/x.md",
        ContextLevel.DETAIL,
    )

    # Directory marker at the account root -> None (no parent dir to scope)
    assert vfs._classify_restore_path(".abstract.md", deleted=False) is None

    # Account-root .ovgitignore is versioned but has no vector side-effect.
    assert vfs._classify_restore_path(".ovgitignore", deleted=False) is None
    assert vfs._classify_restore_path(".ovgitignore", deleted=True) is None


class _SpyExecutor:
    """Records every scheduled vector task as a normalized tuple."""

    def __init__(self):
        self.calls: list[tuple] = []

    async def execute(self, *, uri, mode, wait, ctx):
        self.calls.append(("reindex_file", uri))
        return {"ok": True}

    async def execute_in_current_task(self, *, uri, mode, ctx):
        self.calls.append(("reindex_file", uri))
        return {"ok": True}

    async def reindex_directory_marker(self, *, dir_uri, level, ctx):
        self.calls.append(("reindex_marker", dir_uri, int(level)))

    async def delete_uri_level(self, *, uri, level, ctx):
        self.calls.append(("delete", uri, int(level)))
        return 0


def _patch_reindex_executor(monkeypatch, spy):
    monkeypatch.setattr("openviking.service.search.reindex.ReindexExecutor", lambda: spy)


class _MemTaskStore(FileTaskWorkStore):
    def __init__(self, *, fail_creates: int = 0):
        super().__init__(_FakeAgfs())
        self.fail_creates = fail_creates

    async def create(self, task, *, reject_if_active=False):
        if self.fail_creates:
            self.fail_creates -= 1
            raise OSError("task store temporarily unavailable")
        return await super().create(task, reject_if_active=reject_if_active)


@pytest.fixture
async def restore_reindex_queue(vfs, monkeypatch):
    from types import SimpleNamespace

    from openviking.storage.queuefs.queue_manager import QueueManager
    from openviking.storage.queuefs.reindex_processor import ReindexProcessor

    vfs.agfs.mount("queuefs", "/queue", {"backend": "memory"})
    manager = QueueManager(agfs=vfs.agfs)
    queue = manager.get_queue("Reindex", ReindexProcessor(vfs), allow_create=True)
    service = SimpleNamespace(viking_fs=vfs, _vlm_resolver=None, _vector_config_resolver=None)
    monkeypatch.setattr("openviking.service.search.reindex.get_service", lambda: service)
    monkeypatch.setattr("openviking.server.dependencies.get_service", lambda: service)
    monkeypatch.setattr("openviking.storage.queuefs.get_queue_manager", lambda: manager)

    async def consume():
        while True:
            await queue.dequeue()
            await asyncio.sleep(0.001)

    worker = asyncio.create_task(consume())
    try:
        yield
    finally:
        worker.cancel()
        await asyncio.gather(worker, return_exceptions=True)


@pytest.mark.asyncio
async def test_restore_schedules_siblings_independently(vfs, monkeypatch):
    """Restore schedules each changed source file in sibling directories."""
    spy = _SpyExecutor()

    _patch_reindex_executor(monkeypatch, spy)

    ctx = _make_ctx(account="acct_subsume_sibling")
    await vfs.write_file("viking://resources/proj_a/x.md", b"v1", ctx=ctx)
    await vfs.write_file("viking://resources/proj_b/y.md", b"v1", ctx=ctx)
    c1 = await vfs.commit(message="v1", ctx=ctx)

    await vfs.write_file("viking://resources/proj_a/x.md", b"v2", ctx=ctx)
    await vfs.write_file("viking://resources/proj_b/y.md", b"v2", ctx=ctx)
    await vfs.commit(message="v2", ctx=ctx)

    # Restore the whole resources scope so proj_a + proj_b both revert
    await vfs.restore(
        project_dir="viking://resources",
        source_commit=c1["commit_oid"],
        ctx=ctx,
    )
    await asyncio.sleep(0)
    await asyncio.sleep(0)

    assert sorted(spy.calls) == sorted(
        [
            ("reindex_file", "viking://resources/proj_a/x.md"),
            ("reindex_file", "viking://resources/proj_b/y.md"),
        ]
    )


@pytest.mark.asyncio
async def test_restore_relations_json_has_no_vector_side_effect(vfs, monkeypatch):
    """A restore that only touches `.relations.json` must schedule no vector
    reindex/delete tasks at all.
    """
    spy = _SpyExecutor()

    _patch_reindex_executor(monkeypatch, spy)

    ctx = _make_ctx(account="acct_relations")
    await vfs.write_file("viking://resources/proj/.relations.json", b'{"v":1}', ctx=ctx)
    c1 = await vfs.commit(message="v1", ctx=ctx)

    await vfs.write_file("viking://resources/proj/.relations.json", b'{"v":2}', ctx=ctx)
    c2 = await vfs.commit(
        message="v2",
        paths=["viking://resources/proj/.relations.json"],
        ctx=ctx,
    )
    assert c2["result"] == "created"

    result = await vfs.restore(
        project_dir="viking://resources/proj",
        source_commit=c1["commit_oid"],
        ctx=ctx,
    )
    assert result["result"] == "applied"
    await asyncio.sleep(0)
    await asyncio.sleep(0)

    assert spy.calls == []
    # No vector side-effect -> no tracked task.
    assert "task_id" not in result


@pytest.mark.asyncio
async def test_restore_returns_pollable_task_id(vfs, monkeypatch, restore_reindex_queue):
    """An applied restore with vector side-effects returns a ``task_id`` that
    can be polled without leaving an orphaned admin reindex task.
    """
    from openviking.service.search.reindex import ReindexExecutor
    from openviking.service.task.tracker import (
        TaskTracker,
        get_task_tracker,
        set_task_tracker,
    )

    reindexed = []

    async def run_reindex(_executor, **kwargs):
        context = get_task_context()
        await get_task_tracker().wait_for_task_work(
            context.task_id,
            exclude_work_id=context.work_id,
            timeout=0,
            account_id=context.account_id,
            user_id=context.user_id,
        )
        reindexed.append(kwargs["uri"])
        return {
            "status": "completed",
            "uri": kwargs["uri"],
            "object_type": kwargs["object_type"],
            "mode": kwargs["mode"],
        }

    monkeypatch.setattr(ReindexExecutor, "_run", run_reindex)

    set_task_tracker(TaskTracker(store=_MemTaskStore()))
    try:
        ctx = _make_ctx(account="acct_taskid")
        await vfs.write_file("viking://resources/proj/x.md", b"v1", ctx=ctx)
        c1 = await vfs.commit(message="v1", ctx=ctx)
        await vfs.write_file("viking://resources/proj/x.md", b"v2", ctx=ctx)
        await vfs.commit(message="v2", ctx=ctx)

        result = await vfs.restore(
            project_dir="viking://resources/proj",
            source_commit=c1["commit_oid"],
            ctx=ctx,
        )
        assert result["result"] == "applied"
        task_id = result.get("task_id")
        assert task_id

        tracker = get_task_tracker()
        task = await tracker.wait(
            task_id,
            account_id=ctx.account_id,
            user_id=ctx.user.user_id,
            timeout=1,
        )
        assert task.task_type == "snapshot_restore_reindex"
        assert task.status.value == "completed"
        assert reindexed == ["viking://resources/proj/x.md"]

        tasks = await tracker.list_tasks(
            account_id=ctx.account_id,
            user_id=ctx.user.user_id,
        )
        assert [item.task_type for item in tasks] == ["snapshot_restore_reindex"]

        follow_up = await ReindexExecutor().execute(
            uri="viking://resources/proj/x.md",
            mode="vectors_only",
            wait=True,
            ctx=ctx,
        )
        assert follow_up["status"] == "completed"
    finally:
        set_task_tracker(None)


@pytest.mark.asyncio
async def test_restore_task_registration_failure_falls_back_to_file_reindex(
    vfs,
    monkeypatch,
    restore_reindex_queue,
):
    from openviking.service.search.reindex import ReindexExecutor
    from openviking.service.task.tracker import TaskStatus, TaskTracker, set_task_tracker

    ctx = _make_ctx(account="acct_task_fallback")
    restored_contents = []
    rebuilt = asyncio.Event()

    async def run_reindex(_executor, **kwargs):
        restored_contents.append(await vfs.read(kwargs["uri"], ctx=kwargs["ctx"]))
        rebuilt.set()
        return {
            "status": "completed",
            "uri": kwargs["uri"],
            "object_type": kwargs["object_type"],
            "mode": kwargs["mode"],
        }

    monkeypatch.setattr(ReindexExecutor, "_run", run_reindex)
    tracker = TaskTracker(store=_MemTaskStore(fail_creates=1))
    set_task_tracker(tracker)
    try:
        uri = "viking://resources/proj/a.md"
        await vfs.write_file(uri, b"first version", ctx=ctx)
        first = await vfs.commit(message="v1", ctx=ctx)
        await vfs.write_file(uri, b"second version", ctx=ctx)
        await vfs.commit(message="v2", ctx=ctx)

        result = await vfs.restore(
            project_dir="viking://resources/proj",
            source_commit=first["commit_oid"],
            ctx=ctx,
        )

        assert result["result"] == "applied"
        assert "task_id" not in result
        await asyncio.wait_for(rebuilt.wait(), 1)
        assert restored_contents == [b"first version"]

        tasks = await tracker.list_tasks(account_id=ctx.account_id, user_id=ctx.user.user_id)
        assert len(tasks) == 1
        assert tasks[0].task_type == "admin_reindex"
        task = await tracker.wait(
            tasks[0].task_id,
            account_id=ctx.account_id,
            user_id=ctx.user.user_id,
            timeout=1,
        )
        assert task.status is TaskStatus.COMPLETED
    finally:
        set_task_tracker(None)


# =========================================================================
# 7. Restore concurrency / locking
# =========================================================================


@pytest.mark.asyncio
async def test_restore_concurrent_same_dir_is_rejected(vfs, monkeypatch):
    """While one restore holds the project_dir tree lock during writeback, a
    second restore on the same subtree fails fast with ResourceBusyError
    (manager default timeout is non-blocking).
    """
    from openviking.storage.errors import ResourceBusyError

    spy = _SpyExecutor()

    _patch_reindex_executor(monkeypatch, spy)

    ctx = _make_ctx(account="acct_lock_same")
    await vfs.write_file("viking://resources/proj/a.md", b"v1", ctx=ctx)
    c1 = await vfs.commit(message="v1", paths=["viking://resources/proj/a.md"], ctx=ctx)
    await vfs.write_file("viking://resources/proj/a.md", b"v2", ctx=ctx)
    await vfs.commit(message="v2", paths=["viking://resources/proj/a.md"], ctx=ctx)

    # Gate the first restore *inside* the writeback so it keeps holding the
    # tree lock while the second restore attempts to acquire it.
    orig_run = vfs._async_agfs.run
    holding_lock = asyncio.Event()
    release = asyncio.Event()

    async def gated_run(method_name, *args, **kwargs):
        if method_name == "git_restore" and not kwargs.get("dry_run"):
            holding_lock.set()
            await release.wait()
        return await orig_run(method_name, *args, **kwargs)

    monkeypatch.setattr(vfs._async_agfs, "run", gated_run)

    first = asyncio.create_task(
        vfs.restore(
            project_dir="viking://resources/proj",
            source_commit=c1["commit_oid"],
            ctx=ctx,
        )
    )
    await asyncio.wait_for(holding_lock.wait(), timeout=5)

    # Second restore on the same subtree must be rejected immediately.
    with pytest.raises(ResourceBusyError):
        await vfs.restore(
            project_dir="viking://resources/proj",
            source_commit=c1["commit_oid"],
            ctx=ctx,
        )

    # Release the first restore and let it complete normally.
    release.set()
    result = await asyncio.wait_for(first, timeout=5)
    assert result["result"] == "applied"

    # Lock released: a follow-up restore on the same subtree now succeeds.
    again = await vfs.restore(
        project_dir="viking://resources/proj",
        source_commit=c1["commit_oid"],
        ctx=ctx,
    )
    assert again["result"] in ("applied", "noop")


@pytest.mark.asyncio
async def test_restore_concurrent_sibling_dirs_do_not_block(vfs, monkeypatch):
    """Restores on sibling subtrees hold disjoint tree locks and run
    concurrently — neither blocks the other.
    """
    spy = _SpyExecutor()

    _patch_reindex_executor(monkeypatch, spy)

    ctx = _make_ctx(account="acct_lock_sibling")
    await vfs.write_file("viking://resources/proj_a/x.md", b"v1", ctx=ctx)
    await vfs.write_file("viking://resources/proj_b/y.md", b"v1", ctx=ctx)
    c1 = await vfs.commit(message="v1", ctx=ctx)
    await vfs.write_file("viking://resources/proj_a/x.md", b"v2", ctx=ctx)
    await vfs.write_file("viking://resources/proj_b/y.md", b"v2", ctx=ctx)
    await vfs.commit(message="v2", ctx=ctx)

    # Block both writebacks until both have entered, proving they hold their
    # (distinct) tree locks simultaneously. If the locks conflicted, the second
    # restore would raise ResourceBusyError before reaching git_restore and
    # ``both_in`` would never fire.
    orig_run = vfs._async_agfs.run
    both_in = asyncio.Event()
    release_a = asyncio.Event()
    release_b = asyncio.Event()
    entered = 0

    async def gated_run(method_name, *args, **kwargs):
        nonlocal entered
        if method_name == "git_restore" and not kwargs.get("dry_run"):
            entered += 1
            if entered == 2:
                both_in.set()
            # proj_a is released first; proj_b waits on its own gate.
            await (
                release_a if kwargs.get("project_dir", "").endswith("proj_a") else release_b
            ).wait()
        return await orig_run(method_name, *args, **kwargs)

    monkeypatch.setattr(vfs._async_agfs, "run", gated_run)

    task_a = asyncio.create_task(
        vfs.restore(
            project_dir="viking://resources/proj_a",
            source_commit=c1["commit_oid"],
            ctx=ctx,
        )
    )
    task_b = asyncio.create_task(
        vfs.restore(
            project_dir="viking://resources/proj_b",
            source_commit=c1["commit_oid"],
            ctx=ctx,
        )
    )
    # Both reaching the writeback concurrently proves the tree locks are disjoint.
    await asyncio.wait_for(both_in.wait(), timeout=5)

    # Drain sequentially: both share branch ``main``, so the final ref CAS would
    # otherwise conflict — that guard is independent of the directory lock.
    release_a.set()
    res_a = await asyncio.wait_for(task_a, timeout=5)
    release_b.set()
    res_b = await asyncio.wait_for(task_b, timeout=5)
    assert res_a["result"] == "applied"
    assert res_b["result"] == "applied"


@pytest.mark.asyncio
async def test_vikingfs_gitignore_management_methods(vfs):
    ctx = _make_ctx(account="acct_gitignore_methods")

    assert await vfs.get_gitignore(ctx=ctx) == ""

    await vfs.set_gitignore("*.log\n", ctx=ctx)
    assert await vfs.get_gitignore(ctx=ctx) == "*.log\n"

    result = await vfs.commit(message="track ignore", ctx=ctx)
    assert result["result"] == "created"
    if "ignored" in result:
        assert result["ignored"] == 0

    # Use get_gitignore to verify it's tracked rather than show()
    assert await vfs.get_gitignore(ctx=ctx) == "*.log\n"

    await vfs.delete_gitignore(ctx=ctx)
    assert await vfs.get_gitignore(ctx=ctx) == ""
    await vfs.delete_gitignore(ctx=ctx)
    assert await vfs.get_gitignore(ctx=ctx) == ""


@pytest.mark.asyncio
async def test_vikingfs_commit_respects_account_gitignore(vfs):
    ctx = _make_ctx(account="acct_vfs_ignore")
    await vfs.set_gitignore("*.log\n", ctx=ctx)
    await vfs.write_file("viking://resources/keep.md", b"keep", ctx=ctx)
    await vfs.write_file("viking://resources/skip.log", b"skip", ctx=ctx)

    result = await vfs.commit(message="ignore logs", ctx=ctx)

    assert result["result"] == "created"
    if "ignored" in result:
        assert result["ignored"] == 1
    assert await vfs.show("main", path="viking://resources/keep.md", ctx=ctx) == b"keep"

    # Use get_gitignore instead of show() for account-root .ovgitignore
    assert await vfs.get_gitignore(ctx=ctx) == "*.log\n"

    with pytest.raises(AGFSNotFoundError):
        await vfs.show("main", path="viking://resources/skip.log", ctx=ctx)


@pytest.mark.asyncio
async def test_vikingfs_set_gitignore_rejects_oversized_content(vfs):
    ctx = _make_ctx(account="acct_gitignore_too_large")

    oversized = "a" * (vfs._OVGITIGNORE_MAX_BYTES + 1)
    with pytest.raises(AGFSInvalidOperationError) as excinfo:
        await vfs.set_gitignore(oversized, ctx=ctx)
    assert "too large" in str(excinfo.value).lower()

    # The oversized file was never persisted (write was rejected before any
    # AGFS call): get_gitignore reports the file absent, and committing a
    # freshly-created file works without an ignore-poison failure.
    assert await vfs.get_gitignore(ctx=ctx) == ""
    await vfs.write_file("viking://resources/keep.md", b"keep", ctx=ctx)
    result = await vfs.commit(message="no ignore", ctx=ctx)
    assert result["ignored"] == 0


@pytest.mark.asyncio
async def test_vikingfs_get_gitignore_maps_non_utf8_to_invalid_operation(vfs):
    ctx = _make_ctx(account="acct_gitignore_bad_utf8")

    # Seed a valid file (also creates the account dir), then overwrite it with
    # non-UTF-8 bytes through the raw AGFS path, bypassing set_gitignore.
    await vfs.set_gitignore("*.log\n", ctx=ctx)
    path = vfs._gitignore_agfs_path(ctx)
    await vfs._async_agfs.write(path, b"*.log\n\xff\xfe\n")

    with pytest.raises(AGFSInvalidOperationError) as excinfo:
        await vfs.get_gitignore(ctx=ctx)
    assert "utf-8" in str(excinfo.value).lower()


@pytest.mark.asyncio
async def test_restore_dry_run_for_user_does_not_take_tree_lock(vfs, monkeypatch):
    """A dry run only plans; locking would recreate a deleted project_dir."""
    from openviking.server.identity import Role

    root = _make_ctx(account="acct_dry_user")
    user = RequestContext(user=UserIdentifier("acct_dry_user", "user1"), role=Role.USER)
    await vfs.write_file("viking://resources/proj/a.md", b"v1", ctx=root)
    c1 = await vfs.commit(message="v1", paths=["viking://resources/proj/a.md"], ctx=root)
    await vfs.write_file("viking://resources/proj/a.md", b"v2", ctx=root)
    await vfs.commit(message="v2", paths=["viking://resources/proj/a.md"], ctx=root)

    tree_locks = []
    orig_tree = vfs._async_agfs.pathlock_acquire_tree

    async def spy_tree(path, *args, **kwargs):
        tree_locks.append(path)
        return await orig_tree(path, *args, **kwargs)

    monkeypatch.setattr(vfs._async_agfs, "pathlock_acquire_tree", spy_tree)

    result = await vfs.restore(
        project_dir="viking://resources/proj",
        source_commit=c1["commit_oid"],
        dry_run=True,
        ctx=user,
    )
    assert result["result"] == "dry_run"
    assert any(item["path"] == "a.md" for item in result["diff"]["to_write"])
    assert tree_locks == []

    applied = await vfs.restore(
        project_dir="viking://resources/proj",
        source_commit=c1["commit_oid"],
        ctx=user,
    )
    assert applied["result"] == "applied"
    assert tree_locks == ["/local/acct_dry_user/resources/proj"]


@pytest.fixture
def delete_vfs():
    return VikingFS(agfs=Mock())


@pytest.fixture
def delete_plan(monkeypatch, delete_vfs):
    def install(paths):
        oid = "1" * 40
        response = {
            "result": "dry_run",
            "plan": [{"commit": oid, "changed_paths": paths}],
            "overlay_root": None,
            "reparented": [],
            "deleted": [oid],
            "reclaim_after": 3610,
        }
        binding = AsyncMock(side_effect=[response, {**response, "result": "deleted"}])
        monkeypatch.setattr(delete_vfs._async_agfs, "run", binding)
        return oid, response, binding

    return install


@pytest.mark.parametrize("path", ["user/other/a", "user/other/skills/private/SKILL.md"])
async def test_delete_snapshots_user_rejects_other_user_space(delete_vfs, delete_plan, path):
    from openviking_cli.exceptions import PermissionDeniedError

    oid, _, binding = delete_plan([path])
    ctx = RequestContext(user=_make_ctx().user, role=Role.USER)
    with pytest.raises(PermissionDeniedError) as error:
        await delete_vfs.delete_snapshots(commit_ids=[oid], ctx=ctx, dry_run=True)
    assert "other" not in (str(error.value) + str(error.value.details))
    assert binding.await_count == 1


async def test_delete_snapshots_reauthorizes_changed_plan(delete_vfs, delete_plan):
    from openviking.pyagfs.exceptions import GitConcurrentCommitError
    from openviking_cli.exceptions import InvalidArgumentError

    oid, response, binding = delete_plan(["resources/a"])
    changed = {**response, "plan": [{"commit": oid, "changed_paths": ["agent/skills/s1/SKILL.md"]}]}
    binding.side_effect = [response, GitConcurrentCommitError("CAS conflict"), changed]
    with pytest.raises(InvalidArgumentError):
        await delete_vfs.delete_snapshots(commit_ids=[oid], ctx=_make_ctx())
    assert binding.await_count == 3


@pytest.mark.parametrize("ancestor_is_file", [False, True])
async def test_delete_checks_write_on_nearest_directory(
    delete_vfs, delete_plan, monkeypatch, ancestor_is_file
):
    from openviking.pyagfs.exceptions import AGFSNotADirectoryError
    from openviking.storage.acl import AclAction
    from openviking_cli.exceptions import PermissionDeniedError

    oid, _, binding = delete_plan(["resources/old/file"])
    missing = AGFSNotFoundError("absent")
    responses = (
        [AGFSNotADirectoryError(), {"isDir": False}] if ancestor_is_file else [missing, missing]
    )
    monkeypatch.setattr(
        delete_vfs._async_agfs, "stat", AsyncMock(side_effect=[*responses, {"isDir": True}])
    )
    check = AsyncMock(side_effect=PermissionDeniedError("write denied"))
    monkeypatch.setattr(delete_vfs, "_ensure_access_many", check)
    ctx = RequestContext(user=_make_ctx().user, role=Role.USER)
    with pytest.raises(PermissionDeniedError):
        await delete_vfs.delete_snapshots(commit_ids=[oid], ctx=ctx)
    check.assert_awaited_once_with(["viking://resources"], ctx, action=AclAction.WRITE)
    assert binding.await_count == 1


async def test_delete_delegates_gc_to_expiry(delete_vfs, delete_plan):
    oid, preview, binding = delete_plan([])
    binding.side_effect = [preview, {**preview, "result": "deleted", "gc_enabled": True}]
    reporter = AsyncMock()
    delete_vfs.set_snapshot_gc_reporter(reporter)
    ctx = _make_ctx()

    await delete_vfs.delete_snapshots(commit_ids=[oid], ctx=ctx)

    assert binding.await_args.kwargs["external_gc"] is True
    reporter.assert_awaited_once_with(ctx.account_id, preview["reclaim_after"])


@pytest.mark.asyncio
class TestDeleteSnapshotsRealGit:
    async def test_delete_non_tip_commit(self, vfs):
        ctx = _make_ctx(account="acct_delete_real")
        target = "viking://resources/proj/a.md"
        await vfs.write_file(target, b"v1", ctx=ctx)
        first = await vfs.commit(message="first", paths=[target], ctx=ctx)
        await vfs.write_file(target, b"v2", ctx=ctx)
        second = await vfs.commit(message="second", paths=[target], ctx=ctx)

        result = await vfs.delete_snapshots(
            commit_ids=[first["commit_oid"]], ctx=ctx
        )

        assert result["deleted"] == [first["commit_oid"]]
        with pytest.raises(AGFSNotFoundError):
            await vfs.show(first["commit_oid"], ctx=ctx)
        head = await vfs.show("main", ctx=ctx)
        assert head["oid"] == second["commit_oid"]

    async def test_delete_ref_tip_is_rejected(self, vfs):
        ctx = _make_ctx(account="acct_delete_tip")
        target = "viking://resources/proj/a.md"
        await vfs.write_file(target, b"v1", ctx=ctx)
        tip = await vfs.commit(message="tip", paths=[target], ctx=ctx)

        with pytest.raises(AGFSInvalidOperationError):
            await vfs.delete_snapshots(
                commit_ids=[tip["commit_oid"]], dry_run=True, ctx=ctx
            )

    async def test_cleanup_only_reclaims_own_compile_commits(self, vfs):
        from openviking.service.compile.snapshot_cleanup import CompileSnapshotCleanup

        ctx = _make_ctx(account="acct_cleanup_owned")
        path = "viking://resources/proj/a.md"
        await vfs.write_file(path, b"manual", ctx=ctx)
        manual = await vfs.commit(message="manual version", paths=[path], ctx=ctx)
        await vfs.write_file(path, b"compiled", ctx=ctx)
        task_id = "cmp_" + "a" * 32
        compiled = await vfs.commit(
            message=f"compile {task_id} finish", paths=[path], ctx=ctx
        )
        await vfs.write_file(path, b"later", ctx=ctx)
        await vfs.commit(message="later", paths=[path], ctx=ctx)
        run = {
            "task_id": task_id,
            "meta": {
                "start_snapshot": manual["commit_oid"],
                "finish_snapshot": compiled["commit_oid"],
                "base_snapshot": manual["commit_oid"],
            },
        }
        assert await CompileSnapshotCleanup(None, vfs).delete_run_snapshots(
            "acct_cleanup_owned", "user1", run, set()
        )
        with pytest.raises(AGFSNotFoundError):
            await vfs.show(compiled["commit_oid"], ctx=ctx)
        assert (await vfs.show(manual["commit_oid"], ctx=ctx))["oid"] == manual["commit_oid"]

    async def test_delete_skill_path_is_rejected(self, vfs):
        from openviking_cli.exceptions import InvalidArgumentError

        ctx = _make_ctx(account="acct_delete_skill")
        skill_path = "viking://user/user1/skills/demo/SKILL.md"
        await vfs.write_file(skill_path, b"skill", ctx=ctx)
        skill = await vfs.commit(message="skill", paths=[skill_path], ctx=ctx)
        later_path = "viking://resources/proj/b.md"
        await vfs.write_file(later_path, b"later", ctx=ctx)
        await vfs.commit(message="later", paths=[later_path], ctx=ctx)

        with pytest.raises(
            InvalidArgumentError,
            match="Generic snapshot delete cannot modify Skills",
        ):
            await vfs.delete_snapshots(
                commit_ids=[skill["commit_oid"]], dry_run=True, ctx=ctx
            )
