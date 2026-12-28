# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from __future__ import annotations

import asyncio
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.resource.watch_storage import WATCH_TASK_CONTROL_URIS
from openviking.server.identity import RequestContext, Role
from openviking.storage.abstract_overview import parse_abstract_overview
from openviking.storage.viking_fs import VikingFS
from openviking_cli.exceptions import (
    InvalidArgumentError,
    NotFoundError,
    PermissionDeniedError,
)
from openviking_cli.session.user_id import UserIdentifier
from tests.storage.test_vector_transfer import _RealAclMemoryTransferBackend, _record


def _ctx() -> RequestContext:
    return RequestContext(user=UserIdentifier("acct", "alice"), role=Role.ROOT)


def _user_ctx(*, actor_peer_id: str | None = None) -> RequestContext:
    return RequestContext(
        user=UserIdentifier("acct", "alice"),
        role=Role.USER,
        actor_peer_id=actor_peer_id,
    )


class _CopyAGFS:
    def __init__(
        self,
        *,
        source_is_dir: bool = False,
        target_exists: bool = False,
        fail_copy: bool = False,
        parent_exists: bool = True,
    ):
        self.source_is_dir = source_is_dir
        self.target_exists = target_exists
        self.fail_copy = fail_copy
        self.parent_exists = parent_exists
        self.events: list[tuple] = []
        self.operation_lease = {
            "lease_ref": "copy-operation",
            "owner_id": "copy-owner",
            "ownership_ref": "copy-ownership",
            "owned": True,
        }

    async def stat(self, path, fs_ctx=None, bypass_cache=False):
        self.events.append(("stat", path, fs_ctx))
        if path.endswith("/source") or path.endswith("/source.md"):
            return {"isDir": self.source_is_dir}
        if path == "/local/acct/resources" and self.parent_exists:
            return {"isDir": True}
        if (path.endswith("/target") or path.endswith("/target.md")) and self.target_exists:
            return {"isDir": self.source_is_dir}
        raise FileNotFoundError(path)

    async def pathlock_acquire_batch(self, requests, timeout_secs=0.0, owner_lease_ref=None):
        del timeout_secs
        self.events.append(("acquire-batch", requests, owner_lease_ref))
        return self.operation_lease

    async def pathlock_release(self, lease):
        self.events.append(("release", lease))

    async def cp(self, source, target, recursive=False, fs_ctx=None):
        self.events.append(("cp", source, target, recursive, fs_ctx))
        self.target_exists = True
        if self.fail_copy:
            raise RuntimeError("injected AGFS copy failure")

    async def rm(self, path, recursive=False, fs_ctx=None):
        self.events.append(("rm", path, recursive, fs_ctx))
        if path.endswith("/target") or path.endswith("/target.md"):
            self.target_exists = False


class _DirectoryCopyAGFS(_CopyAGFS):
    def __init__(self):
        super().__init__(source_is_dir=True)
        self.directories = {
            "/local/acct/resources",
            "/local/acct/resources/source",
            "/local/acct/resources/source/empty",
        }
        self.files = {
            "/local/acct/resources/source/.hidden": b"hidden",
            "/local/acct/resources/source/data.bin": b"\x00\xff",
        }
        self.exact_leases: list[tuple[str, dict]] = []

    async def stat(self, path, fs_ctx=None, bypass_cache=False):
        self.events.append(("stat", path, fs_ctx))
        if path in self.directories:
            return {"isDir": True}
        if path in self.files:
            return {"isDir": False}
        raise FileNotFoundError(path)

    async def mkdir(self, path, fs_ctx=None):
        self.events.append(("mkdir", path, fs_ctx))
        self.directories.add(path)

    async def ls(self, path, fs_ctx=None):
        self.events.append(("ls", path, fs_ctx))
        if path not in self.directories:
            raise FileNotFoundError(path)
        prefix = f"{path.rstrip('/')}/"
        entries: dict[str, bool] = {}
        for directory in self.directories:
            if not directory.startswith(prefix):
                continue
            relative = directory[len(prefix) :]
            if relative and "/" not in relative:
                entries[relative] = True
        for file_path in self.files:
            if not file_path.startswith(prefix):
                continue
            relative = file_path[len(prefix) :]
            if relative and "/" not in relative:
                entries[relative] = False
        return [{"name": name, "isDir": is_dir} for name, is_dir in sorted(entries.items())]

    async def pathlock_acquire_exact(self, path, timeout_secs=0.0, owner_lease_ref=None):
        del timeout_secs
        lease = {
            "lease_ref": f"child-{len(self.exact_leases)}",
            "owner_id": owner_lease_ref["owner_id"],
            "ownership_ref": f"child-owner-{len(self.exact_leases)}",
            "owned": True,
        }
        self.exact_leases.append((path, lease))
        self.events.append(("acquire-exact", path, owner_lease_ref))
        return lease

    async def cp(self, source, target, recursive=False, fs_ctx=None):
        self.events.append(("cp", source, target, recursive, fs_ctx))
        self.files[target] = self.files[source]

    async def _copy_file(self, source, target, *, fs_ctx=None):
        await self.cp(source, target, fs_ctx=fs_ctx)

    async def cat(self, path, offset=0, size=-1, stream=False, fs_ctx=None):
        del stream, fs_ctx
        content = self.files[path]
        return content[offset:] if size < 0 else content[offset : offset + size]

    async def write(self, path, data, max_retries=3, fs_ctx=None, auto_pathlock=True):
        del max_retries, fs_ctx, auto_pathlock
        self.files[path] = data if isinstance(data, bytes) else bytes(data)
        return path

    async def rm(self, path, recursive=False, fs_ctx=None):
        self.events.append(("rm", path, recursive, fs_ctx))
        prefix = f"{path.rstrip('/')}/"
        self.directories = {
            item for item in self.directories if item != path and not item.startswith(prefix)
        }
        self.files = {
            item: content
            for item, content in self.files.items()
            if item != path and not item.startswith(prefix)
        }


class _SharedRootCopyAGFS(_DirectoryCopyAGFS):
    """Fake AGFS with shared resources root, own user resources, and internal files."""

    def __init__(self):
        super().__init__()
        self.directories = {
            "/local/acct/resources",
            "/local/acct/resources/docs",
            "/local/acct/user",
            "/local/acct/user/alice",
            "/local/acct/user/alice/resources",
        }
        self.files = {
            "/local/acct/resources/readme.md": b"shared",
            "/local/acct/resources/docs/guide.md": b"guide",
            "/local/acct/resources/.path.ovlock": b"lock",
            **{
                f"/local/acct/{uri.removeprefix('viking://')}": b"watch"
                for uri in WATCH_TASK_CONTROL_URIS
            },
        }


def _real_viking_fs(agfs: _CopyAGFS, *, backend=None) -> VikingFS:
    fs = VikingFS(
        agfs=SimpleNamespace(),
        vector_store=backend,
        acl_manager=backend.acl_manager if backend is not None else None,
    )
    fs._async_agfs = agfs
    return fs


class _DirectoryMoveRollbackAGFS(_DirectoryCopyAGFS):
    def __init__(self):
        super().__init__()
        self.fail_source_delete = True

    async def rm(self, path, recursive=False, fs_ctx=None):
        if path == "/local/acct/resources/source" and self.fail_source_delete:
            self.events.append(("rm", path, recursive, fs_ctx))
            self.fail_source_delete = False
            self.files.pop(f"{path}/data.bin", None)
            self.directories.discard(f"{path}/empty")
            raise RuntimeError("injected partial source delete failure")
        await super().rm(path, recursive=recursive, fs_ctx=fs_ctx)


class _MoveRollbackAGFS(_CopyAGFS):
    def __init__(self):
        super().__init__()
        self.paths = {"/local/acct/resources/source.md"}
        self.fail_source_delete = True

    async def stat(self, path, fs_ctx=None, bypass_cache=False):
        self.events.append(("stat", path, fs_ctx))
        if path == "/local/acct/resources":
            return {"isDir": True}
        if path in self.paths:
            return {"isDir": False}
        raise FileNotFoundError(path)

    async def cp(self, source, target, recursive=False, fs_ctx=None):
        self.events.append(("cp", source, target, recursive, fs_ctx))
        assert source in self.paths
        self.paths.add(target)

    async def rm(self, path, recursive=False, fs_ctx=None):
        self.events.append(("rm", path, recursive, fs_ctx))
        if path.endswith("/source.md") and self.fail_source_delete:
            self.fail_source_delete = False
            self.paths.discard(path)
            raise RuntimeError("injected source delete failure")
        self.paths.discard(path)


def _viking_fs(monkeypatch, agfs: _CopyAGFS) -> VikingFS:
    fs = VikingFS.__new__(VikingFS)
    fs._async_agfs = agfs
    fs.vector_store = None
    fs.acl_manager = None
    monkeypatch.setattr(fs, "_prepare_vector_store_uris", AsyncMock(return_value=object()))
    monkeypatch.setattr(fs, "_ensure_access", AsyncMock())
    monkeypatch.setattr(
        fs,
        "_uri_to_path",
        lambda uri, **_kwargs: f"/local/acct/{uri.removeprefix('viking://')}",
    )
    monkeypatch.setattr(
        fs,
        "_path_to_uri",
        lambda path, **_kwargs: f"viking://{path.removeprefix('/local/acct/')}",
    )
    return fs


@pytest.mark.parametrize(
    "uri",
    ["viking://", "viking://user", "viking://resources", "viking://temp"],
)
@pytest.mark.asyncio
async def test_cp_rejects_non_root_container_sources(monkeypatch, uri):
    fs = _viking_fs(monkeypatch, _CopyAGFS(source_is_dir=True))

    with pytest.raises(PermissionDeniedError, match="container root"):
        await fs._ensure_copy_source_access(uri, recursive=True, ctx=_user_ctx())


@pytest.mark.asyncio
@pytest.mark.parametrize("uri", sorted(WATCH_TASK_CONTROL_URIS))
async def test_cp_rejects_watch_control_source(monkeypatch, uri):
    fs = _viking_fs(monkeypatch, _CopyAGFS())

    with pytest.raises(PermissionDeniedError, match="watch-task control"):
        await fs._ensure_copy_source_access(
            uri,
            recursive=False,
            ctx=_ctx(),
        )


@pytest.mark.asyncio
async def test_cp_rejects_actor_peer_scope_that_can_include_hidden_peers(monkeypatch):
    fs = _viking_fs(monkeypatch, _CopyAGFS(source_is_dir=True))

    with pytest.raises(PermissionDeniedError, match="hidden peer"):
        await fs._ensure_copy_source_access(
            "viking://user/alice/peers",
            recursive=True,
            ctx=_user_ctx(actor_peer_id="peer-a"),
        )


@pytest.mark.asyncio
@pytest.mark.parametrize("role", [Role.USER, Role.ADMIN])
async def test_cp_shared_resources_root_to_own_user_resources(role):
    agfs = _SharedRootCopyAGFS()
    fs = _real_viking_fs(agfs)
    ctx = RequestContext(user=UserIdentifier("acct", "alice"), role=role)

    result = await fs.cp(
        "viking://resources/",
        "viking://user/alice/resources/",
        recursive=True,
        ctx=ctx,
    )

    target = "/local/acct/user/alice/resources"
    assert result["files_created"] == 4
    assert agfs.files[f"{target}/readme.md"] == b"shared"
    assert agfs.files[f"{target}/docs/guide.md"] == b"guide"
    assert f"{target}/.path.ovlock" not in agfs.files
    for uri in WATCH_TASK_CONTROL_URIS:
        assert f"{target}/{uri.rsplit('/', 1)[-1]}" not in agfs.files


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "target", ["viking://user/bob/resources/", "viking://user/alice/memories/"]
)
async def test_cp_shared_resources_root_rejects_other_targets(target):
    agfs = _SharedRootCopyAGFS()
    fs = _real_viking_fs(agfs)

    with pytest.raises(
        PermissionDeniedError, match="requires target under viking://user/alice/resources/"
    ):
        await fs.cp("viking://resources/", target, recursive=True, ctx=_user_ctx())

    assert not any(event[0] == "cp" for event in agfs.events)


@pytest.mark.asyncio
@pytest.mark.parametrize("grant", [None, "1:user:alice"])
async def test_cp_shared_resources_root_respects_acl_descendants(grant):
    agfs = _SharedRootCopyAGFS()
    agfs.files["/local/acct/resources/secret.md"] = b"secret"
    backend = _RealAclMemoryTransferBackend(
        [
            _record(
                "secret",
                "viking://resources/secret.md",
                acl_mode="restricted",
                acl_direct_grants=[grant] if grant else [],
            )
        ]
    )
    fs = _real_viking_fs(agfs, backend=backend)
    kwargs = {"recursive": True, "ctx": _user_ctx(), "maintain_vectors": False}
    if grant is None:
        with pytest.raises(PermissionDeniedError, match="Access denied"):
            await fs.cp("viking://resources/", "viking://user/alice/resources/", **kwargs)
        assert not any(event[0] == "cp" for event in agfs.events)
    else:
        await fs.cp("viking://resources/", "viking://user/alice/resources/", **kwargs)
        assert agfs.files["/local/acct/user/alice/resources/secret.md"] == b"secret"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("role", "source", "target", "target_exists"),
    [
        pytest.param(
            Role.USER,
            "viking://resources/",
            "viking://user/alice/resources/",
            True,
            id="shared-root-merge",
        ),
        pytest.param(
            Role.ROOT,
            "viking://resources/docs",
            "viking://resources/target",
            True,
            id="regular-dir-merge",
        ),
        pytest.param(
            Role.ROOT,
            "viking://resources/docs",
            "viking://resources/fresh",
            False,
            id="new-target-dir",
        ),
    ],
)
async def test_cp_directory_merge_preserves_existing_target_summary(
    role, source, target, target_exists
):
    agfs = _SharedRootCopyAGFS()
    src_uri = source.rstrip("/")
    dst_uri = target.rstrip("/")
    src_path = f"/local/acct/{src_uri.removeprefix('viking://')}"
    dst_path = f"/local/acct/{dst_uri.removeprefix('viking://')}"
    agfs.files[f"{src_path}/.abstract.md"] = b"source summary"
    agfs.files[f"{src_path}/.overview.md"] = b"source overview"
    records = [
        _record("s0", src_uri, level=0, abstract="source summary"),
        _record("s1", src_uri, level=1, abstract="source overview"),
    ]
    if target_exists:
        agfs.directories.add(dst_path)
        agfs.files[f"{dst_path}/.abstract.md"] = b"target summary"
        agfs.files[f"{dst_path}/.overview.md"] = b"target overview"
        records.extend(
            [
                _record("t0", dst_uri, level=0, abstract="target summary"),
                _record("t1", dst_uri, level=1, abstract="target overview"),
            ]
        )
    backend = _RealAclMemoryTransferBackend(records)
    fs = _real_viking_fs(agfs, backend=backend)
    ctx = RequestContext(user=UserIdentifier("acct", "alice"), role=role)

    result = await fs.cp(source, target, recursive=True, ctx=ctx)

    if target_exists:
        assert result["_merged_target_uri"] == dst_uri
        assert agfs.files[f"{dst_path}/.abstract.md"] == b"target summary"
        assert agfs.files[f"{dst_path}/.overview.md"] == b"target overview"
        assert backend.records["t0"]["abstract"] == "target summary"
        assert backend.records["t1"]["abstract"] == "target overview"
    else:
        assert "_merged_target_uri" not in result
        assert agfs.files[f"{dst_path}/.abstract.md"] == b"source summary"
        assert agfs.files[f"{dst_path}/.overview.md"] == b"source overview"
        dst_records = {
            r["level"]: r["abstract"] for r in backend.records.values() if r["uri"] == dst_uri
        }
        assert dst_records == {0: "source summary", 1: "source overview"}


@pytest.mark.asyncio
async def test_cp_vector_failure_keeps_merged_target_files():
    agfs = _SharedRootCopyAGFS()
    agfs.files["/local/acct/user/alice/resources/private.md"] = b"private"
    fs = _real_viking_fs(agfs)
    fs._prepare_vector_store_uris = AsyncMock(return_value=object())
    fs._copy_vector_store_uris = AsyncMock(side_effect=RuntimeError("vector write failed"))

    with pytest.raises(RuntimeError, match="vector write failed"):
        await fs.cp(
            "viking://resources/",
            "viking://user/alice/resources/",
            recursive=True,
            ctx=_user_ctx(),
        )

    assert agfs.files["/local/acct/user/alice/resources/private.md"] == b"private"
    assert agfs.files["/local/acct/user/alice/resources/readme.md"] == b"shared"
    assert not any(event[0] == "rm" for event in agfs.events)


@pytest.mark.asyncio
async def test_mv_shared_resources_root_still_requires_root():
    agfs = _SharedRootCopyAGFS()
    fs = _real_viking_fs(agfs)
    with pytest.raises(PermissionDeniedError, match="namespace root"):
        await fs.mv("viking://resources/", "viking://user/alice/resources/", ctx=_user_ctx())
    assert not any(event[0] in {"cp", "rm"} for event in agfs.events)


@pytest.mark.asyncio
async def test_cp_file_uses_exact_locks_agfs_copy_then_vector_copy(monkeypatch):
    agfs = _CopyAGFS()
    fs = _viking_fs(monkeypatch, agfs)
    vector_copy = AsyncMock()
    monkeypatch.setattr(fs, "_copy_vector_store_uris", vector_copy, raising=False)

    await fs.cp(
        "viking://resources/source.md",
        "viking://resources/target.md",
        ctx=_ctx(),
    )

    acquire = next(event for event in agfs.events if event[0] == "acquire-batch")
    assert acquire[1] == [
        {"path": "/local/acct/resources/source.md", "kind": "exact"},
        {"path": "/local/acct/resources/target.md", "kind": "exact"},
    ]
    copy_event = next(event for event in agfs.events if event[0] == "cp")
    assert copy_event[1:4] == (
        "/local/acct/resources/source.md",
        "/local/acct/resources/target.md",
        False,
    )
    assert copy_event[4]["lease_ref"] == "copy-operation"
    fs._prepare_vector_store_uris.assert_awaited_once_with(
        "viking://resources/source.md",
        "viking://resources/target.md",
        recursive=False,
        ctx=replace(_ctx(), bypass_acl=True),
    )
    vector_copy.assert_awaited_once_with(
        fs._prepare_vector_store_uris.return_value,
        ctx=replace(_ctx(), bypass_acl=True),
    )
    assert agfs.events[-1] == ("release", agfs.operation_lease)


@pytest.mark.asyncio
async def test_cp_directory_requires_recursive_before_locking(monkeypatch):
    agfs = _CopyAGFS(source_is_dir=True)
    fs = _viking_fs(monkeypatch, agfs)

    with pytest.raises(InvalidArgumentError, match="recursive"):
        await fs.cp(
            "viking://resources/source",
            "viking://resources/target",
            recursive=False,
            ctx=_ctx(),
        )

    assert not any(event[0] == "acquire-batch" for event in agfs.events)


@pytest.mark.asyncio
async def test_cp_directory_preserves_entries_with_bounded_copy(monkeypatch):
    agfs = _DirectoryCopyAGFS()
    source_path = "/local/acct/resources/source"
    target_path = "/local/acct/resources/target"
    agfs.files.update({f"{source_path}/{i}.bin": bytes([i]) for i in range(8)})
    source_files = dict(agfs.files)
    copy = agfs._copy_file
    active = peak = 0

    async def tracked_copy(source, target, *, fs_ctx):
        nonlocal active, peak
        active += 1
        peak = max(peak, active)
        try:
            await asyncio.sleep(0)
            await copy(source, target, fs_ctx=fs_ctx)
        finally:
            active -= 1

    monkeypatch.setattr(agfs, "_copy_file", tracked_copy)
    fs = _viking_fs(monkeypatch, agfs)

    result = await fs.cp(
        "viking://resources/source",
        "viking://resources/target",
        recursive=True,
        ctx=_ctx(),
    )

    acquire = next(event for event in agfs.events if event[0] == "acquire-batch")
    assert acquire[1] == [
        {"path": source_path, "kind": "tree"},
        {"path": target_path, "kind": "tree"},
    ]
    assert agfs.exact_leases == []
    assert f"{target_path}/empty" in agfs.directories
    assert agfs.files == {
        **source_files,
        **{
            target_path + path.removeprefix(source_path): content
            for path, content in source_files.items()
        },
    }
    assert result["files_created"] == len(source_files) + 2
    assert peak == 8
    assert [event[1] for event in agfs.events if event[0] == "ls"] == [
        source_path,
        f"{source_path}/empty",
    ]
    assert {event[4]["lease_ref"] for event in agfs.events if event[0] == "cp"} == {
        "copy-operation"
    }


@pytest.mark.asyncio
async def test_cp_directory_rewrites_generated_sidecar_frontmatter_and_links(monkeypatch):
    agfs = _DirectoryCopyAGFS()
    source_overview = b"""---
directory: viking://resources/source/
source:
  kind: url
  uri: https://example.com/original
generated_by:
  component: SemanticProcessor
  trigger: semantic_refresh
freshness:
  total_entries: 1
  sampled_entries: 1
  unsampled_entries: 0
  pending_child_changes: 0
---

# Source

[chapter](viking://resources/source/%E7%AB%A0%E8%8A%82.md)
"""
    source_abstract = b"""---
directory: viking://resources/source/
---

See viking://resources/source/data.bin.
"""
    nested_abstract = b"""---
directory: viking://resources/source/nested/
---

Back to viking://resources/source/data.bin.
"""
    agfs.directories.add("/local/acct/resources/source/nested")
    agfs.files["/local/acct/resources/source/.overview.md"] = source_overview
    agfs.files["/local/acct/resources/source/.abstract.md"] = source_abstract
    agfs.files["/local/acct/resources/source/nested/.abstract.md"] = nested_abstract
    fs = _viking_fs(monkeypatch, agfs)
    monkeypatch.setattr(fs, "_copy_vector_store_uris", AsyncMock(), raising=False)

    await fs.cp(
        "viking://resources/source",
        "viking://resources/target",
        recursive=True,
        ctx=_ctx(),
    )

    target_overview = agfs.files["/local/acct/resources/target/.overview.md"]
    overview_doc = parse_abstract_overview(target_overview)
    assert overview_doc.metadata["directory"] == "viking://resources/target/"
    assert overview_doc.metadata["source"] == {
        "kind": "url",
        "uri": "https://example.com/original",
    }
    assert "[chapter](viking://resources/target/章节.md)" in overview_doc.body
    assert "viking://resources/source" not in target_overview.decode()

    target_abstract = agfs.files["/local/acct/resources/target/.abstract.md"]
    abstract_doc = parse_abstract_overview(target_abstract)
    assert abstract_doc.metadata["directory"] == "viking://resources/target/"
    assert "viking://resources/target/data.bin" in abstract_doc.body
    assert "viking://resources/source" not in target_abstract.decode()

    target_nested = agfs.files["/local/acct/resources/target/nested/.abstract.md"]
    nested_doc = parse_abstract_overview(target_nested)
    assert nested_doc.metadata["directory"] == "viking://resources/target/nested/"
    assert "viking://resources/target/data.bin" in nested_doc.body
    assert "viking://resources/source" not in target_nested.decode()


@pytest.mark.asyncio
async def test_cp_rejects_missing_target_parent_before_locking(monkeypatch):
    agfs = _CopyAGFS(parent_exists=False)
    fs = _viking_fs(monkeypatch, agfs)
    monkeypatch.setattr(fs, "_copy_vector_store_uris", AsyncMock(), raising=False)

    with pytest.raises(NotFoundError) as exc_info:
        await fs.cp(
            "viking://resources/source.md",
            "viking://resources/target.md",
            ctx=_ctx(),
        )

    assert exc_info.value.message == "Directory not found: viking://resources"
    assert exc_info.value.details == {
        "resource": "viking://resources",
        "type": "directory",
    }
    assert not any(event[0] == "acquire-batch" for event in agfs.events)


@pytest.mark.asyncio
async def test_mv_rejects_missing_target_parent_before_locking(monkeypatch):
    agfs = _CopyAGFS(parent_exists=False)
    fs = _viking_fs(monkeypatch, agfs)
    monkeypatch.setattr(fs, "_update_vector_store_uris", AsyncMock())

    with pytest.raises(NotFoundError) as exc_info:
        await fs.mv(
            "viking://resources/source.md",
            "viking://resources/target.md",
            ctx=_ctx(),
        )

    assert exc_info.value.message == "Directory not found: viking://resources"
    assert exc_info.value.details == {
        "resource": "viking://resources",
        "type": "directory",
    }
    assert not any(event[0] == "acquire-batch" for event in agfs.events)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("operation", "vector_method"),
    [("cp", "_copy_vector_store_uris"), ("mv", "_update_vector_store_uris")],
)
async def test_transfer_stops_before_vector_write_when_agfs_copy_fails(
    monkeypatch, operation, vector_method
):
    agfs = _CopyAGFS(fail_copy=True)
    fs = _viking_fs(monkeypatch, agfs)
    vector_write = AsyncMock()
    monkeypatch.setattr(fs, vector_method, vector_write)

    with pytest.raises(RuntimeError, match="injected AGFS copy failure"):
        await getattr(fs, operation)(
            "viking://resources/source.md",
            "viking://resources/target.md",
            ctx=_ctx(),
        )

    assert not any(
        event[0:3] == ("rm", "/local/acct/resources/target.md", False) for event in agfs.events
    )
    assert agfs.target_exists
    vector_write.assert_not_awaited()


@pytest.mark.asyncio
async def test_cp_keeps_target_file_when_vector_copy_fails(monkeypatch):
    agfs = _CopyAGFS()
    fs = _viking_fs(monkeypatch, agfs)
    monkeypatch.setattr(
        fs,
        "_copy_vector_store_uris",
        AsyncMock(side_effect=RuntimeError("vector copy failed")),
        raising=False,
    )

    with pytest.raises(RuntimeError, match="vector copy failed"):
        await fs.cp(
            "viking://resources/source.md",
            "viking://resources/target.md",
            ctx=_ctx(),
        )

    assert not any(event[0] == "rm" for event in agfs.events)
    assert agfs.target_exists


@pytest.mark.asyncio
async def test_cp_keeps_existing_merge_target_when_vector_copy_fails(monkeypatch):
    agfs = _DirectoryCopyAGFS()
    agfs.directories.add("/local/acct/resources/target")
    agfs.files["/local/acct/resources/target/only.txt"] = b"keep"
    fs = _viking_fs(monkeypatch, agfs)
    monkeypatch.setattr(
        fs,
        "_copy_vector_store_uris",
        AsyncMock(side_effect=RuntimeError("vector copy failed")),
        raising=False,
    )

    with pytest.raises(RuntimeError, match="vector copy failed"):
        await fs.cp(
            "viking://resources/source",
            "viking://resources/target",
            recursive=True,
            ctx=_ctx(),
        )

    assert agfs.files["/local/acct/resources/target/only.txt"] == b"keep"
    assert not any(event[0] == "rm" for event in agfs.events)


@pytest.mark.asyncio
async def test_mv_keeps_target_when_source_delete_fails(monkeypatch):
    agfs = _MoveRollbackAGFS()
    fs = _viking_fs(monkeypatch, agfs)
    vector_move = AsyncMock()
    monkeypatch.setattr(fs, "_update_vector_store_uris", vector_move)

    with pytest.raises(RuntimeError, match="injected source delete failure"):
        await fs.mv(
            "viking://resources/source.md",
            "viking://resources/target.md",
            ctx=_ctx(),
        )

    assert agfs.paths == {"/local/acct/resources/target.md"}
    assert [event[1:3] for event in agfs.events if event[0] == "cp"] == [
        ("/local/acct/resources/source.md", "/local/acct/resources/target.md")
    ]
    assert vector_move.await_args_list[0].args == (fs._prepare_vector_store_uris.return_value,)
    assert vector_move.await_count == 1


@pytest.mark.asyncio
async def test_mv_directory_keeps_target_after_partial_source_delete(monkeypatch):
    agfs = _DirectoryMoveRollbackAGFS()
    fs = _viking_fs(monkeypatch, agfs)
    vector_move = AsyncMock()
    monkeypatch.setattr(fs, "_update_vector_store_uris", vector_move)
    with pytest.raises(RuntimeError, match="partial source delete"):
        await fs.mv("viking://resources/source", "viking://resources/target", ctx=_ctx())
    assert agfs.files == {
        "/local/acct/resources/source/.hidden": b"hidden",
        "/local/acct/resources/target/.hidden": b"hidden",
        "/local/acct/resources/target/data.bin": b"\x00\xff",
    }
    assert "/local/acct/resources/target/empty" in agfs.directories
    assert "/local/acct/resources/source/empty" not in agfs.directories
    assert vector_move.await_count == 1


@pytest.mark.asyncio
async def test_persist_temp_tree_explicitly_enables_same_mount_fast_path(monkeypatch):
    fs = VikingFS.__new__(VikingFS)
    fs._async_agfs = SimpleNamespace(cp=AsyncMock())
    monkeypatch.setattr(fs, "_ensure_access", AsyncMock())
    monkeypatch.setattr(
        fs,
        "_uri_to_path",
        lambda uri, **_kwargs: f"/local/acct/{uri.removeprefix('viking://')}",
    )
    monkeypatch.setattr(fs, "_pathlock_fs_ctx", lambda *_args, **_kwargs: {"lease_ref": "x"})
    monkeypatch.setattr(fs, "_ensure_parent_dirs", AsyncMock())

    await fs.persist_temp_tree(
        "viking://temp/import-1",
        "viking://resources/doc-1",
        ctx=_ctx(),
        lease_ref={"lease_ref": "x"},
    )

    fs._async_agfs.cp.assert_awaited_once_with(
        "/local/acct/temp/import-1",
        "/local/acct/resources/doc-1",
        recursive=True,
        fs_ctx={"lease_ref": "x"},
        allow_same_mount_fast_path=True,
    )


@pytest.mark.asyncio
async def test_mv_preserves_original_error_when_vector_failure_cleanup_fails(monkeypatch):
    agfs = _CopyAGFS()
    fs = _viking_fs(monkeypatch, agfs)
    monkeypatch.setattr(
        fs,
        "_update_vector_store_uris",
        AsyncMock(side_effect=RuntimeError("vector move failed")),
    )
    monkeypatch.setattr(
        fs,
        "_cleanup_transfer_target",
        AsyncMock(side_effect=RuntimeError("target cleanup failed")),
    )

    with pytest.raises(RuntimeError, match="vector move failed"):
        await fs.mv("viking://resources/source.md", "viking://resources/target.md", ctx=_ctx())
    assert agfs.target_exists
    assert not any(
        event[0:3] == ("rm", "/local/acct/resources/source.md", False) for event in agfs.events
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["cp", "mv"])
@pytest.mark.parametrize("nested", [False, True])
async def test_transfer_rejects_type_conflicts_before_copy(monkeypatch, operation, nested):
    agfs = _DirectoryCopyAGFS()
    if nested:
        agfs.directories.update(
            {"/local/acct/resources/target", "/local/acct/resources/target/data.bin"}
        )
    else:
        agfs.files["/local/acct/resources/target"] = b"target is a file"
    fs = _viking_fs(monkeypatch, agfs)
    before = dict(agfs.files)
    kwargs = {"recursive": True} if operation == "cp" else {}
    with pytest.raises(InvalidArgumentError):
        await getattr(fs, operation)(
            "viking://resources/source", "viking://resources/target", ctx=_ctx(), **kwargs
        )
    assert agfs.files == before
    assert not any(event[0] in {"cp", "rm"} for event in agfs.events)


@pytest.mark.asyncio
@pytest.mark.parametrize("permission", ["source_denied", "target_write", "target_manage"])
async def test_cp_requires_readable_source_and_manage_for_directory_merge(permission):
    source, target = "viking://resources/source", "viking://resources/target"
    agfs = _DirectoryCopyAGFS()
    agfs.directories.add("/local/acct/resources/target")
    agfs.directories.add("/local/acct/resources/source/nested")
    agfs.files["/local/acct/resources/source/nested/secret.md"] = b"nested"
    agfs.files["/local/acct/resources/target/data.bin"] = b"old"
    agfs.files["/local/acct/resources/target/only.txt"] = b"keep"
    if permission == "source_denied":
        agfs.files["/local/acct/resources/target/nested"] = b"type conflict"
    target_grant = "3:user:alice" if permission == "target_write" else "7:user:alice"
    backend = _RealAclMemoryTransferBackend(
        [
            _record("a-source", source, acl_mode="restricted", acl_direct_grants=["1:user:alice"]),
            _record("b-target", target, acl_mode="restricted", acl_direct_grants=[target_grant]),
            _record(
                "c-secret",
                f"{source}/nested/secret.md",
                acl_mode="restricted",
                acl_direct_grants=[] if permission == "source_denied" else ["1:user:alice"],
            ),
            # Neither absent files nor an older index level may block an otherwise readable copy.
            _record(
                "d-orphan", f"{source}/missing.md", acl_mode="restricted", acl_direct_grants=[]
            ),
            _record("e-stale-source", source, level=1, acl_mode="restricted", acl_direct_grants=[]),
        ]
    )
    fs = VikingFS(agfs=SimpleNamespace(), vector_store=backend, acl_manager=backend.acl_manager)
    fs._async_agfs = agfs
    before = dict(agfs.files)
    ctx = _user_ctx()
    if permission == "target_manage":
        await fs.cp(source, target, recursive=True, ctx=ctx)
        assert agfs.files["/local/acct/resources/target/data.bin"] == b"\x00\xff"
        assert agfs.files["/local/acct/resources/target/only.txt"] == b"keep"
        assert all(
            agfs.files[path] == content for path, content in before.items() if "/source/" in path
        )
        assert not ctx.bypass_acl
    else:
        with pytest.raises(PermissionDeniedError):
            await fs.cp(source, target, recursive=True, ctx=ctx)
        assert agfs.files == before
        assert not any(event[0] == "cp" for event in agfs.events)


@pytest.mark.asyncio
async def test_mv_preserves_missing_source_error_when_orphan_cleanup_fails(monkeypatch):
    agfs = _CopyAGFS()
    fs = _viking_fs(monkeypatch, agfs)
    monkeypatch.setattr(fs, "_copy_for_mv", AsyncMock(side_effect=FileNotFoundError("source gone")))
    monkeypatch.setattr(
        fs, "_delete_from_vector_store", AsyncMock(side_effect=RuntimeError("cleanup failed"))
    )
    with pytest.raises(FileNotFoundError, match="source gone"):
        await fs.mv("viking://resources/source.md", "viking://resources/target.md", ctx=_ctx())
    assert not any(event[0] == "rm" for event in agfs.events)
