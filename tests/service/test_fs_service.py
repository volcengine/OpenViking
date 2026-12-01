# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Tests for file-system service coordination behavior."""

import asyncio
import json
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import ANY, AsyncMock, call

import pytest

from openviking.core.global_policy import PolicyPathScope, PolicyScopePlan
from openviking.pyagfs.exceptions import AGFSAlreadyExistsError, AGFSIoError, AGFSNotFoundError
from openviking.resource.watch_manager import WatchManager, WatchPathLocks
from openviking.resource.watch_store import WatchMoveResult
from openviking.resource.watch_store_file import FileWatchStore
from openviking.resource.watch_types import WatchAuthority
from openviking.server.identity import DataAccessScope, RequestContext, Role
from openviking.server.user_config import ResolvedPrivacyConfig
from openviking.service import fs_service as fs_module
from openviking.service.fs_service import FSService, ListingPage
from openviking.service.mcp_service import MCPService, MCPToolMount
from openviking.service.task_work_index import bind_task_context
from openviking.storage.abstract_overview import body_for_preview
from openviking.storage.acl import AclAction
from openviking.storage.errors import LockAcquisitionError, ResourceBusyError
from openviking.storage.live_context_mount_store import (
    LiveContextMountRecord,
    LiveContextMountStore,
)
from openviking.storage.queuefs.semantic_ops.freshness_policy import FreshnessAction
from openviking.storage.viking_fs import VikingFS
from openviking_cli.exceptions import (
    ConflictError,
    InvalidArgumentError,
    NotFoundError,
    OpenVikingError,
    PermissionDeniedError,
    ResourceExhaustedError,
)
from openviking_cli.session.user_id import UserIdentifier
from tests.utils.watch_fixtures import local_viking_fs


@pytest.fixture
def live_mount_fs(local_fs_service, request_context, monkeypatch):
    fs, viking_fs = local_fs_service
    ctx = replace(request_context, role=Role.ROOT)
    owner = SimpleNamespace(fs=fs, viking_fs=viking_fs)
    mount_store = LiveContextMountStore(viking_fs)
    mcps = MCPService(owner, mount_store)
    mcps._async_agfs = viking_fs._async_agfs
    fs.set_dependencies(viking_fs=viking_fs)
    monkeypatch.setattr(
        fs_module,
        "enqueue_directory_refresh",
        AsyncMock(return_value=(FreshnessAction.REFRESH_NOW, None)),
    )
    return fs, mcps, viking_fs, ctx


async def _seed_live_mount(services, uri):
    _, mcps, viking_fs, ctx = services
    tool_uri = "viking://agent/tools/weather/current.json"
    content = mcps._render_live_context_node(
        tool_uri,
        {"input_revision": "revision"},
        "Weather",
        None,
        30,
        {"city": "Beijing"},
    )
    await viking_fs.write_file(uri, content, ctx=ctx)
    async with mcps._mount_store.lock(ctx):
        await mcps._mount_store.upsert(
            LiveContextMountRecord(
                node_uri=uri,
                mcp_name="weather",
                tool_name="current",
                tool_uri=tool_uri,
                input_revision="revision",
                args_json='{"city":"Beijing"}',
                data=json.dumps({"title": "Weather", "timeout_seconds": 30}),
                created_at="2026-01-01T00:00:00+00:00",
            ),
            ctx,
        )


async def _live_mount_uris(services):
    _, mcps, _, ctx = services
    return {
        record.node_uri
        for record in await mcps._mount_store.list(ctx, tools_roots=("viking://agent/tools",))
    }


@pytest.mark.parametrize(
    "uri",
    [
        "viking://resources/live/weather.md",
        "viking://system/memory/memory_templates/custom/weather.md",
    ],
)
async def test_rm_clears_live_mount_records(live_mount_fs, uri):
    fs, _, viking_fs, ctx = live_mount_fs
    await _seed_live_mount(live_mount_fs, uri)
    await fs.rm(uri, ctx=ctx, wait=True)
    assert not await viking_fs.exists(uri, ctx=ctx)
    assert await _live_mount_uris(live_mount_fs) == set()


async def test_recursive_rm_clears_only_matching_mounts(live_mount_fs):
    fs, _, viking_fs, ctx = live_mount_fs
    root = "viking://resources/live_%"
    removed = {f"{root}/weather.md", f"{root}/nested/other.md"}
    retained = {f"{root}-sibling/weather.md", "viking://resources/live_XX/weather.md"}
    for uri in removed | retained:
        await _seed_live_mount(live_mount_fs, uri)
    await fs.rm(root + "/", ctx=ctx, recursive=True, wait=True)
    assert await _live_mount_uris(live_mount_fs) == retained
    assert not await viking_fs.exists(root, ctx=ctx)


async def test_plain_rm_does_not_persist_mount_database(live_mount_fs, monkeypatch):
    fs, mcps, viking_fs, ctx = live_mount_fs
    uri = "viking://resources/plain.md"
    await viking_fs.write_file(uri, "ordinary file", ctx=ctx)
    persist = AsyncMock()
    monkeypatch.setattr(mcps._mount_store, "_write_database", persist)
    await fs.rm(uri, ctx=ctx)
    persist.assert_not_awaited()
    assert not await viking_fs.exists(uri, ctx=ctx)


async def test_rm_failure_preserves_live_mount_record(live_mount_fs, monkeypatch):
    fs, _, viking_fs, ctx = live_mount_fs
    uri = "viking://resources/live/weather.md"
    await _seed_live_mount(live_mount_fs, uri)
    monkeypatch.setattr(viking_fs, "rm", AsyncMock(side_effect=RuntimeError("delete failed")))
    with pytest.raises(RuntimeError, match="delete failed"):
        await fs.rm(uri, ctx=ctx)
    assert await _live_mount_uris(live_mount_fs) == {uri}
    assert await viking_fs.exists(uri, ctx=ctx)


@pytest.mark.parametrize("persistent_failure", [False, True])
async def test_rm_retries_record_persistence_without_repeating_deletion(
    live_mount_fs, monkeypatch, persistent_failure
):
    fs, mcps, viking_fs, ctx = live_mount_fs
    uri = "viking://resources/live/weather.md"
    await _seed_live_mount(live_mount_fs, uri)
    original = mcps._mount_store._write_database
    attempts = 0

    async def fail_write(connection, request_ctx):
        nonlocal attempts
        attempts += 1
        if persistent_failure or attempts == 1:
            raise OSError("persistence unavailable")
        await original(connection, request_ctx)

    monkeypatch.setattr(mcps._mount_store, "_write_database", fail_write)
    remove = AsyncMock(wraps=viking_fs.rm)
    monkeypatch.setattr(viking_fs, "rm", remove)
    if persistent_failure:
        with pytest.raises(OpenVikingError) as raised:
            await fs.rm(uri, ctx=ctx)
        assert raised.value.details["reconciliation_required"] is True
        assert await _live_mount_uris(live_mount_fs) == {uri}
    else:
        await fs.rm(uri, ctx=ctx)
        assert await _live_mount_uris(live_mount_fs) == set()
    assert attempts == 2
    remove.assert_awaited_once()
    assert not await viking_fs.exists(uri, ctx=ctx)


@pytest.mark.parametrize("batch", [False, True])
async def test_unmount_reuses_rm_without_locking_twice(live_mount_fs, batch):
    _, mcps, viking_fs, ctx = live_mount_fs
    uri = "viking://resources/live/weather.md"
    await _seed_live_mount(live_mount_fs, uri)
    operation = (
        mcps.batch_unmount([uri], ctx, wait=True) if batch else mcps.unmount(uri, ctx, wait=True)
    )
    await asyncio.wait_for(operation, timeout=5)
    assert not await viking_fs.exists(uri, ctx=ctx)
    assert await _live_mount_uris(live_mount_fs) == set()


async def test_cancelled_rm_still_cleans_live_mount_record(live_mount_fs, monkeypatch):
    fs, _, viking_fs, ctx = live_mount_fs
    uri = "viking://resources/live/weather.md"
    await _seed_live_mount(live_mount_fs, uri)
    started, release = asyncio.Event(), asyncio.Event()
    original = viking_fs.rm

    async def paused(*args, **kwargs):
        started.set()
        await release.wait()
        return await original(*args, **kwargs)

    monkeypatch.setattr(viking_fs, "rm", paused)
    caller = asyncio.create_task(fs.rm(uri, ctx=ctx))
    await asyncio.wait_for(started.wait(), timeout=5)
    caller.cancel()
    release.set()
    with pytest.raises(asyncio.CancelledError):
        await caller
    assert not await viking_fs.exists(uri, ctx=ctx)
    assert await _live_mount_uris(live_mount_fs) == set()


async def test_catalog_deletion_does_not_reacquire_mount_lock(live_mount_fs):
    _, mcps, viking_fs, ctx = live_mount_fs
    uri = "viking://agent/tools/weather/current.json"
    await viking_fs.write_file(uri, "{}", ctx=ctx)
    async with mcps._lock(ctx.account_id):
        await asyncio.wait_for(mcps._publish_catalog("weather", [], {"current"}, ctx), timeout=5)
    assert not await viking_fs.exists(uri, ctx=ctx)


@pytest.mark.parametrize("move", [False, True])
@pytest.mark.parametrize("recursive", [False, True])
async def test_live_mount_transfer_uses_shared_store(live_mount_fs, move, recursive):
    fs, mcps, viking_fs, ctx = live_mount_fs
    source, target = "viking://resources/source", "viking://resources/target"
    suffix = "/nested/live.md" if recursive else ".md"
    await _seed_live_mount(live_mount_fs, source + suffix)
    original = await mcps._mount_store.get(source + suffix, ctx)
    from_uri, to_uri = (source, target) if recursive else (source + suffix, target + suffix)
    if move:
        await fs.mv(from_uri, to_uri, ctx)
    else:
        await fs.cp(from_uri, to_uri, recursive, ctx)
    copied = await mcps._mount_store.get(target + suffix, ctx)
    assert copied is not None
    assert copied.args_json == original.args_json
    assert copied.tool_uri == original.tool_uri
    assert copied.data == original.data
    if move:
        assert copied.created_at == original.created_at
    assert await _live_mount_uris(live_mount_fs) == (
        {target + suffix} if move else {source + suffix, target + suffix}
    )
    assert await viking_fs.exists(source + suffix, ctx=ctx) is (not move)
    await mcps.unmount(target + suffix, ctx, wait=True)
    assert await _live_mount_uris(live_mount_fs) == (set() if move else {source + suffix})


@pytest.mark.parametrize("move", [False, True])
async def test_mount_transfer_merge_preserves_unaffected_records(live_mount_fs, move):
    fs, mcps, viking_fs, ctx = live_mount_fs
    source, target = "viking://resources/src", "viking://resources/dst"
    for uri in (
        f"{source}/live.md",
        f"{target}/live.md",
        f"{target}/plain.md",
        f"{target}/keep.md",
    ):
        await _seed_live_mount(live_mount_fs, uri)
    await viking_fs.write_file(f"{source}/plain.md", "ordinary", ctx=ctx)
    if move:
        await fs.mv(source, target, ctx)
    else:
        await fs.cp(source, target, True, ctx)
    expected = {f"{target}/live.md", f"{target}/keep.md"}
    if not move:
        expected.add(f"{source}/live.md")
    assert await _live_mount_uris(live_mount_fs) == expected
    assert await mcps._mount_store.get(f"{target}/plain.md", ctx) is None


@pytest.mark.parametrize("move", [False, True])
async def test_failed_live_mount_transfer_keeps_records(live_mount_fs, monkeypatch, move):
    fs, _, viking_fs, ctx = live_mount_fs
    source, target = "viking://resources/source.md", "viking://resources/target.md"
    await _seed_live_mount(live_mount_fs, source)
    await _seed_live_mount(live_mount_fs, target)
    monkeypatch.setattr(
        viking_fs, "mv" if move else "cp", AsyncMock(side_effect=RuntimeError("transfer failed"))
    )
    with pytest.raises(RuntimeError, match="transfer failed"):
        if move:
            await fs.mv(source, target, ctx)
        else:
            await fs.cp(source, target, False, ctx)
    assert await _live_mount_uris(live_mount_fs) == {source, target}


@pytest.mark.parametrize("move", [False, True])
async def test_live_mount_transfer_persistence_failure_reports_reconciliation(
    live_mount_fs, monkeypatch, move
):
    fs, mcps, viking_fs, ctx = live_mount_fs
    source, target = "viking://resources/source.md", "viking://resources/target.md"
    await _seed_live_mount(live_mount_fs, source)
    persist = AsyncMock(side_effect=OSError("unavailable"))
    monkeypatch.setattr(mcps._mount_store, "_write_database", persist)
    with pytest.raises(OpenVikingError) as raised:
        if move:
            await fs.mv(source, target, ctx)
        else:
            await fs.cp(source, target, False, ctx)
    assert raised.value.details["reconciliation_required"] is True
    assert await viking_fs.exists(target, ctx=ctx)
    assert await _live_mount_uris(live_mount_fs) == {source}
    assert persist.await_count == 2


async def test_unmount_preconditions_hold_mount_lock(live_mount_fs, monkeypatch):
    fs, mcps, viking_fs, ctx = live_mount_fs
    uri = "viking://resources/live.md"
    await _seed_live_mount(live_mount_fs, uri)
    checked, proceed, validated = asyncio.Event(), asyncio.Event(), asyncio.Event()
    original_get = mcps._mount_store.get
    first_read = True

    async def pause_first_get(node_uri, request_ctx):
        nonlocal first_read
        record = await original_get(node_uri, request_ctx)
        if first_read:
            first_read = False
            checked.set()
            await proceed.wait()
        return record

    async def tool_document(*_args):
        validated.set()
        return {"input_revision": "new", "tool": {"inputSchema": {"type": "object"}}}

    async def write(uri, content, *, ctx, **_kwargs):
        await viking_fs.write_file(uri, content, ctx=ctx)

    monkeypatch.setattr(mcps._mount_store, "get", pause_first_get)
    monkeypatch.setattr(mcps, "_tool", tool_document)
    monkeypatch.setattr(fs, "write", write)
    unmount = asyncio.create_task(mcps.unmount(uri, ctx, wait=True))
    await asyncio.wait_for(checked.wait(), timeout=5)
    remount = asyncio.create_task(
        mcps.mount("viking://agent/tools/weather/current.json", uri, "New", None, 30, {}, ctx)
    )
    await asyncio.wait_for(validated.wait(), timeout=5)
    assert not remount.done()
    proceed.set()
    await asyncio.wait_for(asyncio.gather(unmount, remount), timeout=5)
    assert await viking_fs.exists(uri, ctx=ctx)
    assert (await mcps._mount_store.get(uri, ctx)).input_revision == "new"


async def test_unmount_does_not_delete_unregistered_file(live_mount_fs):
    _, mcps, viking_fs, ctx = live_mount_fs
    uri = "viking://resources/plain.md"
    await viking_fs.write_file(uri, "ordinary", ctx=ctx)
    with pytest.raises(NotFoundError):
        await mcps.unmount(uri, ctx)
    assert await viking_fs.read_file(uri, ctx=ctx) == "ordinary"


async def test_batch_unmount_reports_partial_failure(live_mount_fs):
    _, mcps, _, ctx = live_mount_fs
    removed = "viking://resources/live.md"
    missing = "viking://resources/missing.md"
    await _seed_live_mount(live_mount_fs, removed)
    result = await mcps.batch_unmount([missing, removed], ctx, wait=True)
    assert result["succeeded"] == [removed]
    assert result["failed"][0]["node_uri"] == missing
    assert result["failed"][0]["applied"] is False
    assert result["not_attempted"] == []
    assert await _live_mount_uris(live_mount_fs) == set()


@pytest.mark.parametrize("batch", [False, True])
async def test_unmount_stops_before_file_deletion_on_persistence_failure(
    live_mount_fs, monkeypatch, batch
):
    fs, mcps, viking_fs, ctx = live_mount_fs
    first, second = "viking://resources/one.md", "viking://resources/two.md"
    for uri in (first, second):
        await _seed_live_mount(live_mount_fs, uri)
    monkeypatch.setattr(
        mcps._mount_store, "_write_database", AsyncMock(side_effect=OSError("unavailable"))
    )
    remove = AsyncMock(wraps=fs.rm)
    monkeypatch.setattr(fs, "rm", remove)
    with pytest.raises(OpenVikingError, match="file deletion was not attempted") as raised:
        if batch:
            await mcps.batch_unmount([first, second], ctx)
        else:
            await mcps.unmount(first, ctx)
    assert raised.value.details["reconciliation_required"] is True
    if batch:
        assert raised.value.details["not_attempted"] == [second]
    remove.assert_not_awaited()
    assert await _live_mount_uris(live_mount_fs) == {first, second}
    assert await viking_fs.exists(first, ctx=ctx)
    assert await viking_fs.exists(second, ctx=ctx)


async def test_batch_mount_records_use_store(live_mount_fs, monkeypatch):
    fs, mcps, viking_fs, ctx = live_mount_fs
    tool_uri = "viking://agent/tools/weather/current.json"
    monkeypatch.setattr(
        mcps,
        "_tool",
        AsyncMock(
            return_value={"input_revision": "revision", "tool": {"inputSchema": {"type": "object"}}}
        ),
    )

    async def write(uri, content, *, ctx, **_kwargs):
        await viking_fs.write_file(uri, content, ctx=ctx)

    monkeypatch.setattr(fs, "write", write)
    uris = ["viking://resources/one.md", "viking://resources/two.md"]
    mounts = [
        MCPToolMount(tool_uri, uri, "Weather", None, 30, {"city": "Beijing"}, None) for uri in uris
    ]
    result = await mcps.batch_mount(mounts, ctx)
    assert result["succeeded"] == uris
    assert await _live_mount_uris(live_mount_fs) == set(uris)
    await mcps.batch_unmount(uris, ctx)
    assert await _live_mount_uris(live_mount_fs) == set()


@pytest.fixture(autouse=True)
def run_fs_operations_inline(monkeypatch):
    async def run_tracked_operation(_task_type, *, operation, **_kwargs):
        with bind_task_context("test-task", "default", "test-user", enqueued_work=[]):
            return await operation(), "test-task"

    monkeypatch.setattr(
        "openviking.service.fs_service.run_tracked_operation",
        run_tracked_operation,
    )


class _FakePathLockAGFS:
    """Grants every PathLock batch and records it."""

    def __init__(self, events=None):
        self.requests = []
        self.held = 0
        self.events = events
        self.stat = AsyncMock(side_effect=AGFSNotFoundError("target not found"))

    async def pathlock_acquire_batch(self, requests, timeout_secs=0.0, owner_lease_ref=None):
        del timeout_secs, owner_lease_ref
        self.requests.append(list(requests))
        self.held += 1
        if self.events is not None:
            self.events.append(("lock", *(request["path"] for request in requests)))
        return {"lease_ref": f"lease-{len(self.requests)}"}

    async def pathlock_release(self, _lease):
        self.held -= 1
        if self.events is not None:
            self.events.append(("unlock",))


def _local_path(uri, ctx=None):
    del ctx
    return f"/local/default/{uri.removeprefix('viking://')}"


def _with_pathlock(viking_fs, *, is_dir=False, events=None):
    """Give a VikingFS double what FSService needs to hold Watch scopes."""
    viking_fs._async_agfs = _FakePathLockAGFS(events)
    viking_fs._uri_to_path = _local_path
    viking_fs._transfer_parent_path = lambda path: path.rsplit("/", 1)[0]
    viking_fs._validate_transfer_paths = lambda *_paths: None
    viking_fs._ensure_transfer_parent_directory = AsyncMock()
    viking_fs._ensure_transfer_target_type = AsyncMock()
    if not hasattr(viking_fs, "exists"):
        viking_fs.exists = AsyncMock(return_value=True)
    if not hasattr(viking_fs, "stat"):
        viking_fs.stat = AsyncMock(return_value={"isDir": is_dir})
    return viking_fs


class _FakeVikingFS:
    def __init__(
        self,
        *,
        rm_error=None,
        mv_errors=None,
        events=None,
        parent_exists=True,
        is_dir=True,
    ):
        self._ensure_access = AsyncMock()
        self._ensure_destination_access = AsyncMock()
        self.rm_calls = []
        self.mv_calls = []
        self.cp_calls = []
        self.rm_error = rm_error
        self.mv_errors = list(mv_errors or [])
        self.events = events
        self.parent_exists = parent_exists
        self.is_dir = is_dir
        _with_pathlock(self, events=events)

    async def exists(self, uri, ctx=None):
        return self.parent_exists

    async def stat(self, uri, ctx=None, **_kwargs):
        return {"isDir": self.is_dir}

    async def rm(self, uri, recursive=False, ctx=None, lease_ref=None):
        if lease_ref is not None:
            assert self._async_agfs.held
        self.rm_calls.append({"uri": uri, "recursive": recursive, "ctx": ctx})
        if self.rm_error:
            raise self.rm_error
        return {"estimated_deleted_count": 3}

    async def mv(self, from_uri, to_uri, ctx=None, lease_ref=None):
        assert lease_ref is not None and self._async_agfs.held
        self.mv_calls.append({"from_uri": from_uri, "to_uri": to_uri, "ctx": ctx})
        if self.events is not None:
            self.events.append(("mv", from_uri, to_uri))
        if self.mv_errors:
            error = self.mv_errors.pop(0)
            if error is not None:
                raise error
        return {"source_acl": {}}

    async def cp(self, from_uri, to_uri, recursive=False, ctx=None, lease_ref=None):
        assert lease_ref is not None and self._async_agfs.held
        self.cp_calls.append(
            {
                "from_uri": from_uri,
                "to_uri": to_uri,
                "recursive": recursive,
                "ctx": ctx,
            }
        )
        if self.events is not None:
            self.events.append(("cp", from_uri, to_uri))
        return {
            "operation_id": "copy-1",
            "operation": "copy",
            "from": from_uri,
            "to": to_uri,
            "recursive": recursive,
        }


@pytest.mark.asyncio
async def test_stat_optionally_skips_count_and_reports_lock(request_context, local_fs_service):
    service, viking_fs = local_fs_service
    uri = "viking://resources/docs"
    await viking_fs.mkdir(uri, ctx=request_context)
    count = AsyncMock(return_value=2)
    viking_fs.vector_store = SimpleNamespace(count=count)

    default = await service.stat(uri, request_context)
    selected = await service.stat(uri, request_context, skip_count=True, include_lock_status=True)

    assert default["count"] == 2
    assert "isLocked" not in default
    assert "count" not in selected
    assert selected["isLocked"] is False
    count.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "resolved_uri",
    [
        "viking://user/default/memories/notes.md",
        "viking://system/memory/memory_templates/custom/demo.md",
    ],
)
async def test_stat_resolves_record_id_before_namespace_policy(
    request_context, local_fs_service, resolved_uri
):
    service, viking_fs = local_fs_service
    record_id = "0123456789abcdef0123456789abcdef"
    ctx = replace(request_context, role=Role.ROOT)
    await viking_fs.write_file(resolved_uri, "stored content", ctx=ctx)
    lookup = AsyncMock(return_value=[{"uri": resolved_uri}])
    viking_fs.vector_store = SimpleNamespace(get=lookup)

    result = await service.stat(record_id, ctx, include_lock_status=True)

    assert result["uri"] == resolved_uri
    assert result["isDir"] is False
    assert result["isLocked"] is False
    assert ("id" in result) is resolved_uri.startswith("viking://user/")
    lookup.assert_awaited_once_with([record_id], ctx=ctx)


@pytest.mark.asyncio
async def test_stat_missing_record_id_preserves_not_found(request_context, local_fs_service):
    service, viking_fs = local_fs_service
    record_id = "0123456789abcdef0123456789abcdef"
    lookup = AsyncMock(return_value=[])
    viking_fs.vector_store = SimpleNamespace(get=lookup)

    with pytest.raises(NotFoundError, match=record_id):
        await service.stat(record_id, request_context)

    lookup.assert_awaited_once_with([record_id], ctx=request_context)


@pytest.mark.asyncio
async def test_stat_by_record_id_preserves_access_denial(request_context, local_fs_service):
    service, viking_fs = local_fs_service
    record_id = "0123456789abcdef0123456789abcdef"
    resolved_uri = "viking://user/other/memories/private.md"
    owner = RequestContext(user=UserIdentifier(request_context.account_id, "other"), role=Role.ROOT)
    await viking_fs.write_file(resolved_uri, "private", ctx=owner)
    lookup = AsyncMock(return_value=[{"uri": resolved_uri}])
    viking_fs.vector_store = SimpleNamespace(get=lookup)

    assert (await service.stat(record_id, owner))["uri"] == resolved_uri
    with pytest.raises(PermissionDeniedError, match="Access denied"):
        await service.stat(record_id, request_context)


class _MkdirPathlockAGFS:
    """One conflicting scope at a time, waiting up to the requested timeout."""

    def __init__(self):
        self._lock = asyncio.Lock()
        self.held = False
        self.requests = []
        self.stat = AsyncMock(side_effect=AGFSNotFoundError("target not found"))

    async def pathlock_acquire_batch(self, requests, timeout_secs=0.0, owner_lease_ref=None):
        del owner_lease_ref
        try:
            await asyncio.wait_for(self._lock.acquire(), timeout=timeout_secs or None)
        except asyncio.TimeoutError as exc:
            raise LockAcquisitionError("path is busy") from exc
        self.held = True
        self.requests.append(list(requests))
        return {"lease_ref": f"mkdir-{len(self.requests)}"}

    async def pathlock_release(self, _lease):
        self.held = False
        self._lock.release()


class _MkdirVikingFS:
    def __init__(self):
        self.directory_exists = False
        self.abstract_content = None
        self._ensure_access = AsyncMock()
        self._async_agfs = _MkdirPathlockAGFS()
        self._uri_to_path = _local_path

    async def exists(self, uri, ctx=None):
        del ctx
        return self.directory_exists or uri != "viking://resources/shared"

    async def mkdir(self, _uri, ctx=None, lease_ref=None):
        del ctx
        assert self._async_agfs.held and lease_ref is not None
        if self.directory_exists:
            raise AGFSAlreadyExistsError("directory already exists")
        self.directory_exists = True

    async def write_file(self, _uri, content, ctx=None, lease_ref=None):
        del ctx
        assert self._async_agfs.held
        assert lease_ref is not None
        self.abstract_content = content


@pytest.mark.asyncio
async def test_concurrent_default_mkdir_vectorizes_once(monkeypatch, request_context):
    viking_fs = _MkdirVikingFS()
    vectorized = []
    probes = 0
    both_probed = asyncio.Event()

    async def probe_missing_target(*_args, **_kwargs):
        nonlocal probes
        probes += 1
        if probes == 2:
            both_probed.set()
        await asyncio.wait_for(both_probed.wait(), timeout=5)
        raise AGFSNotFoundError("target not found")

    viking_fs._async_agfs.stat.side_effect = probe_missing_target

    async def record_vectorization(**kwargs):
        assert viking_fs._async_agfs.held
        vectorized.append(kwargs["abstract"])
        await asyncio.sleep(0)

    monkeypatch.setattr(
        "openviking.service.fs_service.vectorize_directory_meta", record_vectorization
    )
    service = FSService(viking_fs=viking_fs)

    results = await asyncio.gather(
        service.mkdir("viking://resources/shared", ctx=request_context),
        service.mkdir("viking://resources/shared", ctx=request_context),
        return_exceptions=True,
    )

    assert sum(result is None for result in results) == 1
    assert sum(isinstance(result, AGFSAlreadyExistsError) for result in results) == 1

    assert body_for_preview(viking_fs.abstract_content) == "# shared"
    assert vectorized == ["# shared"]
    assert len(viking_fs._async_agfs.requests) == 2
    # Lock the intended directory without extending its scope to the parent.
    assert viking_fs._async_agfs.requests[0] == [
        {"path": "/local/default/resources/shared", "kind": "tree"}
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "uri,is_dir",
    [
        ("viking://resources/existing", True),
        ("viking://resources/existing/", True),
        ("viking://resources/existing.md", False),
        ("viking://system/memory/memory_templates/custom/existing", True),
    ],
)
async def test_mkdir_existing_target_skips_tree_lock(monkeypatch, request_context, uri, is_dir):
    viking_fs = _FakeVikingFS()
    viking_fs._async_agfs.stat.side_effect = None
    viking_fs._async_agfs.stat.return_value = {"isDir": is_dir}
    viking_fs.mkdir = AsyncMock()
    viking_fs.write_file = AsyncMock()
    viking_fs.prepare_acl_update = AsyncMock()
    vectorize = AsyncMock()
    monkeypatch.setattr(fs_module, "vectorize_directory_meta", vectorize)
    watch_manager = SimpleNamespace(has_running_overlap=AsyncMock())
    service = FSService(viking_fs=viking_fs, watch_manager=watch_manager)

    with pytest.raises(AGFSAlreadyExistsError):
        await service.mkdir(uri, ctx=request_context)

    directory_uri = uri.rstrip("/")
    viking_fs._ensure_access.assert_awaited_once_with(
        directory_uri, request_context, action=AclAction.WRITE
    )
    viking_fs._async_agfs.stat.assert_awaited_once_with(
        _local_path(directory_uri), bypass_cache=True
    )
    assert viking_fs._async_agfs.requests == []
    watch_manager.has_running_overlap.assert_not_awaited()
    viking_fs.mkdir.assert_not_awaited()
    viking_fs.write_file.assert_not_awaited()
    viking_fs.prepare_acl_update.assert_not_awaited()
    vectorize.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "uri",
    [
        "viking://resources/existing",
        "viking://system/memory/memory_templates/custom/existing",
    ],
)
async def test_mkdir_permission_denied_skips_existence_probe(request_context, uri):
    viking_fs = _FakeVikingFS()
    viking_fs._ensure_access.side_effect = PermissionDeniedError("write denied")
    viking_fs.mkdir = AsyncMock()
    service = FSService(viking_fs=viking_fs)

    with pytest.raises(PermissionDeniedError):
        await service.mkdir(uri, ctx=request_context)

    viking_fs._async_agfs.stat.assert_not_awaited()
    assert viking_fs._async_agfs.requests == []
    viking_fs.mkdir.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("kwargs", [{"description": "unsupported"}, {"acl": {}}])
async def test_file_only_mkdir_rejects_options_before_existence_probe(request_context, kwargs):
    viking_fs = _FakeVikingFS()
    viking_fs.mkdir = AsyncMock()
    service = FSService(viking_fs=viking_fs)

    with pytest.raises(InvalidArgumentError):
        await service.mkdir(
            "viking://system/memory/memory_templates/custom/existing",
            ctx=request_context,
            **kwargs,
        )

    viking_fs._ensure_access.assert_awaited_once()
    viking_fs._async_agfs.stat.assert_not_awaited()
    assert viking_fs._async_agfs.requests == []
    viking_fs.mkdir.assert_not_awaited()


@pytest.mark.asyncio
async def test_mkdir_existence_probe_propagates_storage_error(request_context):
    viking_fs = _FakeVikingFS()
    error = AGFSIoError("metadata service not found")
    viking_fs._async_agfs.stat.side_effect = error
    viking_fs.mkdir = AsyncMock()
    service = FSService(viking_fs=viking_fs)

    with pytest.raises(AGFSIoError) as raised:
        await service.mkdir("viking://resources/existing", ctx=request_context)

    assert raised.value is error
    assert viking_fs._async_agfs.requests == []
    viking_fs.mkdir.assert_not_awaited()


@pytest.mark.asyncio
async def test_write_forwards_tags_and_tag_mode_to_content_coordinator(
    monkeypatch, request_context
):
    seen = {}

    class FakeCoordinator:
        def __init__(self, **_kwargs):
            pass

        async def write(self, **kwargs):
            seen.update(kwargs)
            return {"uri": kwargs["uri"]}

    monkeypatch.setattr("openviking.service.fs_service.ContentWriteCoordinator", FakeCoordinator)
    service = FSService(viking_fs=object())

    await service.write(
        "viking://resources/demo.md",
        "updated",
        request_context,
        tags=["env=prod"],
        tag_mode="append",
    )

    assert seen["tags"] == ["env=prod"]
    assert seen["tag_mode"] == "append"


class _FakeWatchManager:
    def __init__(self, *, events=None):
        self.move_calls = []
        self.move_errors = []
        self.deactivate_calls = []
        self.events = events
        self.running = []
        self.overlap_calls = []

    async def has_running_overlap(self, account_id, uris):
        self.overlap_calls.append({"account_id": account_id, "uris": list(uris)})
        return self.running.pop(0) if self.running else False

    async def move(self, *, account_id, from_uri, to_uri, task_ids=None):
        self.move_calls.append(
            {
                "account_id": account_id,
                "from_uri": from_uri,
                "to_uri": to_uri,
                "task_ids": task_ids,
            }
        )
        if self.events is not None:
            self.events.append(("watch-move", from_uri, to_uri))
        if self.move_errors:
            error = self.move_errors.pop(0)
            if error is not None:
                raise error
        moved_ids = ("watch-1",) if task_ids is None else tuple(task_ids)
        return WatchMoveResult(account_id, from_uri, to_uri, moved_ids)

    async def deactivate_tasks_under_uri_internal(self, uri, account_id):
        self.deactivate_calls.append({"uri": uri, "account_id": account_id})
        return [SimpleNamespace(task_id="watch-1")]


class _FakeQueueManager:
    SEMANTIC = "semantic"

    def __init__(self):
        self.messages = []

    def get_queue(self, name, allow_create=False):
        assert name == self.SEMANTIC
        assert allow_create is True
        return self

    async def enqueue(self, msg):
        self.messages.append(msg)


@pytest.fixture
def request_context():
    return RequestContext(
        user=UserIdentifier("default", "ryoma"),
        role=Role.USER,
    )


@pytest.mark.asyncio
async def test_read_visible_strips_memory_metadata_before_slicing(request_context):
    raw = 'line one\nline two\n\n<!-- MEMORY_FIELDS\n{"secret":"hidden"}\n-->'
    viking_fs = SimpleNamespace(
        read_file=AsyncMock(return_value=raw), authorize_read=lambda ctx, targets: ctx
    )
    service = FSService(viking_fs=viking_fs)
    uri = "viking://user/ryoma/memories/notes/private.md"

    assert await service.read_visible(uri, ctx=request_context, offset=3, limit=1) == ""
    viking_fs.read_file.assert_awaited_once_with(uri, ctx=request_context)


@pytest.mark.parametrize(
    "raw",
    [
        'visible\n<!-- MEMORY_FIELDS\n{"secret":"hidden"}\n-->',
        'visible\n\n<!-- MEMORY_FIELDS {"secret":"hidden"} -->',
        'visible <!-- MEMORY_FIELDS {"secret":"hidden"} -->',
    ],
)
@pytest.mark.asyncio
async def test_read_visible_strips_supported_memory_metadata_trailers(
    request_context,
    raw,
):
    uri = "viking://user/ryoma/memories/notes/private.md"
    service = FSService(
        viking_fs=SimpleNamespace(
            read_file=AsyncMock(return_value=raw), authorize_read=lambda ctx, targets: ctx
        ),
    )

    assert await service.read_visible(uri, ctx=request_context) == "visible"


@pytest.mark.asyncio
async def test_read_visible_preserves_non_memory_content(request_context):
    raw = 'visible\n<!-- MEMORY_FIELDS {"example":true} -->'
    viking_fs = VikingFS(agfs=SimpleNamespace())
    viking_fs._async_agfs = SimpleNamespace(
        stat=AsyncMock(return_value={"isDir": False, "size": len(raw.encode())}),
        read=AsyncMock(return_value=raw.encode()),
    )
    service = FSService(
        viking_fs=viking_fs,
        privacy_sanitizer=SimpleNamespace(
            max_content_bytes=len(raw.encode()),
            settings_for_uri=AsyncMock(return_value=ResolvedPrivacyConfig(mode="auto_strict")),
            sanitize=AsyncMock(return_value=SimpleNamespace(content=raw)),
        ),
    )

    assert (
        await service.read_visible(
            "viking://resources/example.md",
            ctx=request_context,
            offset=1,
            limit=1,
        )
        == '<!-- MEMORY_FIELDS {"example":true} -->'
    )

    # A file that grows after stat must still be rejected by the bounded read.
    viking_fs._async_agfs.read.return_value = raw.encode() + b"extra"
    with pytest.raises(ResourceExhaustedError) as exc:
        await service.read_visible("viking://resources/example.md", ctx=request_context)
    assert exc.value.details["reason"] == "privacy_visible_read_limit_exceeded"
    service._privacy_sanitizer.sanitize.assert_awaited_once()


@pytest.mark.asyncio
async def test_grep_projects_memory_content_but_keeps_resource_fast_path(request_context):
    viking_fs = SimpleNamespace(grep=AsyncMock(return_value={"matches": []}))
    service = FSService(viking_fs=viking_fs)

    await service.grep(
        "viking://user/ryoma/memories",
        "secret",
        ctx=request_context,
    )
    memory_kwargs = viking_fs.grep.await_args.kwargs
    transform = memory_kwargs["content_transform"]
    assert (
        transform(
            'visible\n<!-- MEMORY_FIELDS {"secret":"hidden"} -->',
            "viking://user/ryoma/memories/private.md",
        )
        == "visible"
    )

    viking_fs.grep.reset_mock()
    await service.grep("viking://resources", "secret", ctx=request_context)
    assert "content_transform" not in viking_fs.grep.await_args.kwargs

    viking_fs.grep.reset_mock()
    await service.grep(
        "viking://user/ryoma/sessions/session-1",
        "secret",
        ctx=request_context,
    )
    assert "content_transform" not in viking_fs.grep.await_args.kwargs


@pytest.mark.asyncio
async def test_grep_projects_tags_for_each_match(request_context):
    matches = [
        {"uri": "viking://resources/a.md", "line": 1, "content": "needle"},
        {"uri": "viking://resources/b.md", "line": 2, "content": "needle"},
    ]
    viking_fs = SimpleNamespace(grep=AsyncMock(return_value={"matches": matches, "count": 2}))

    class FakeVikingDB:
        async def filter(self, **_kwargs):
            return [
                {
                    "uri": "viking://resources/a.md",
                    "level": 2,
                    "search_tags": ["team=search", "env=prod"],
                },
                {
                    "uri": "viking://resources/b.md",
                    "level": 2,
                    "search_tags": [],
                },
            ]

    service = FSService(viking_fs=viking_fs, vikingdb=FakeVikingDB())
    result = await service.grep(
        "viking://resources", "needle", ctx=request_context, include_tags=True
    )

    assert result["matches"] == [
        {
            "uri": "viking://resources/a.md",
            "line": 1,
            "content": "needle",
            "tags": ["team=search", "env=prod"],
        },
        {
            "uri": "viking://resources/b.md",
            "line": 2,
            "content": "needle",
            "tags": [],
        },
    ]


@pytest.mark.asyncio
async def test_grep_skips_tag_projection_without_tags_or_include_tags(request_context):
    matches = [{"uri": "viking://resources/a.md", "line": 1, "content": "needle"}]
    viking_fs = SimpleNamespace(grep=AsyncMock(return_value={"matches": matches, "count": 1}))

    class FakeVikingDB:
        async def filter(self, **_kwargs):
            raise AssertionError("plain grep should not load tags")

    service = FSService(viking_fs=viking_fs, vikingdb=FakeVikingDB())

    result = await service.grep("viking://resources", "needle", ctx=request_context)

    assert result["matches"] == matches


@pytest.mark.asyncio
async def test_plain_listing_preserves_visibility_and_limits_storage_reads(
    request_context, monkeypatch
):
    selected = {"uri": "viking://resources/docs", "isDir": True}
    entries = [selected, {"uri": "viking://resources/probe", "isDir": True}]
    viking_fs = VikingFS(agfs=SimpleNamespace())
    monkeypatch.setattr(viking_fs, "_ensure_access", AsyncMock())
    monkeypatch.setattr(
        viking_fs, "_ls_original", AsyncMock(return_value=[dict(e) for e in entries])
    )
    monkeypatch.setattr(viking_fs, "_tree_original", AsyncMock(return_value=entries))
    summary = AsyncMock(
        side_effect=lambda uri, field, ctx: "L0 summary" if field == "abstract" else "L1 overview"
    )
    monkeypatch.setattr(viking_fs, "_read_directory_summary", summary)

    class FakeVikingDB:
        async def filter(self, **_kwargs):
            raise AssertionError("plain filesystem reads should not load tags")

    service = FSService(viking_fs=viking_fs, vikingdb=FakeVikingDB())

    assert await service.ls(
        "viking://resources",
        ctx=request_context,
        node_limit=1,
        include_abstract=True,
        include_overview=True,
    ) == ListingPage(
        entries=[{**selected, "abstract": "L0 summary", "overview": "L1 overview"}],
        has_more=True,
    )
    assert await service.tree("viking://resources", ctx=request_context) == ListingPage(
        entries=entries, has_more=False
    )
    summary.assert_has_awaits(
        [
            call(selected["uri"], "abstract", ctx=request_context),
            call(selected["uri"], "overview", ctx=request_context),
        ],
        any_order=True,
    )
    assert summary.await_count == 2

    monkeypatch.setattr(viking_fs, "_ls_original", AsyncMock(return_value=[]))
    monkeypatch.setattr(viking_fs, "_tree_original", AsyncMock(return_value=[]))
    metadata = AsyncMock(side_effect=AGFSNotFoundError("missing"))
    monkeypatch.setattr(viking_fs._async_agfs, "stat", metadata)
    missing_uri = "viking://resources/missing"
    empty_page = ListingPage(entries=[], has_more=False)
    assert await service.ls(missing_uri, ctx=request_context) == empty_page
    metadata.reset_mock()
    assert await service.tree(missing_uri, ctx=request_context, directories_only=True) == empty_page
    metadata.assert_not_awaited()

    container_uri = "viking://user/owner/container"
    scope = DataAccessScope(
        owner_user_id="owner",
        operation=AclAction.READ,
        plan=PolicyScopePlan("allowed", (PolicyPathScope("container/child.md", False),), ()),
        policy_hash=None,
        request_root=container_uri,
        requested_targets=(container_uri,),
        effective_targets=(f"{container_uri}/child.md",),
    )
    ctx = replace(request_context, role=Role.GLOBAL, data_access=scope)
    metadata.side_effect = None
    metadata.return_value = {"isDir": False}
    with pytest.raises(PermissionDeniedError, match="only directories are traversable"):
        await service.tree(container_uri, ctx=ctx, directories_only=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("recursive", [False, True])
@pytest.mark.parametrize("tags", [None, ["env=prod"]])
async def test_listing_loads_file_abstracts_after_filtering_and_pagination(
    request_context, monkeypatch, recursive, tags
):
    entries = [
        {"uri": f"viking://resources/{name}.md", "isDir": False} for name in ("a", "b", "c", "d")
    ]

    async def fetch(_uri, show_all_hidden=False, node_limit=None, *, offset=0, **_kwargs):
        page = entries[offset : offset + node_limit if node_limit else None]
        return [dict(entry) for entry in page]

    async def filter_tags(**_kwargs):
        return [
            {
                **entry,
                "level": 2,
                "search_tags": ["env=dev" if index == 0 else "env=prod"],
            }
            for index, entry in enumerate(entries)
        ]

    selected = entries[2 if tags else 1]
    lookup = AsyncMock(return_value={selected["uri"]: "Indexed file summary"})
    store = SimpleNamespace(
        get_l2_abstracts_by_uris=lookup, filter=AsyncMock(side_effect=filter_tags)
    )
    viking_fs = VikingFS(agfs=SimpleNamespace(), vector_store=store)
    monkeypatch.setattr(viking_fs, "_ensure_access", AsyncMock())
    monkeypatch.setattr(viking_fs, "_ls_original", fetch)
    monkeypatch.setattr(viking_fs, "_tree_original", fetch)
    service = FSService(viking_fs=viking_fs, vikingdb=store)

    page = await service.ls(
        "viking://resources",
        ctx=request_context,
        offset=1,
        node_limit=1,
        include_abstract=True,
        include_overview=True,
        tags=tags,
        recursive=recursive,
    )

    assert page.has_more is True
    assert len(page.entries) == 1
    assert page.entries[0]["uri"] == selected["uri"]
    assert page.entries[0]["abstract"] == "Indexed file summary"
    assert page.entries[0]["overview"] == ""
    lookup.assert_awaited_once_with([selected["uri"]], ctx=request_context)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "options",
    [
        {"output": "original"},
        {"output": "agent", "include_abstract": False},
        {"output": "agent", "include_abstract": False, "include_overview": True},
        {"simple": True, "include_abstract": True},
    ],
)
async def test_listing_without_abstracts_does_not_query_vector_store(
    request_context, monkeypatch, options
):
    entry = {"uri": "viking://resources/a.md", "isDir": False, "access": "read"}
    lookup = AsyncMock()
    viking_fs = VikingFS(
        agfs=SimpleNamespace(), vector_store=SimpleNamespace(get_l2_abstracts_by_uris=lookup)
    )
    monkeypatch.setattr(viking_fs, "_ensure_access", AsyncMock())
    monkeypatch.setattr(viking_fs, "_ls_original", AsyncMock(return_value=[entry]))

    page = await FSService(viking_fs=viking_fs).ls(
        "viking://resources", ctx=request_context, **options
    )

    assert len(page.entries) == 1
    if not options.get("simple"):
        assert "abstract" not in page.entries[0]
    lookup.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("method_name", ["ls", "tree"])
@pytest.mark.parametrize(
    ("entry_count", "expected_has_more"),
    [(1, False), (2, False), (3, True)],
)
async def test_ls_and_tree_detect_more_entries_with_n_plus_one(
    request_context, method_name, entry_count, expected_has_more
):
    entries = [
        {"uri": f"viking://resources/{index}.md", "isDir": False} for index in range(entry_count)
    ]

    async def fetch(*_args, offset=0, node_limit=None, **_kwargs):
        return entries[offset:] if node_limit is None else entries[offset : offset + node_limit]

    viking_fs = SimpleNamespace(
        ls=AsyncMock(side_effect=fetch),
        tree=AsyncMock(side_effect=fetch),
    )
    service = FSService(viking_fs=viking_fs)

    page = await getattr(service, method_name)(
        "viking://resources",
        ctx=request_context,
        offset=0,
        node_limit=2,
    )

    assert page.entries == entries[:2]
    assert page.has_more is expected_has_more
    fetch_mock = getattr(viking_fs, method_name)
    assert fetch_mock.await_args.kwargs["node_limit"] == 3


@pytest.mark.asyncio
async def test_glob_skips_tag_projection_without_tags_or_include_tags(request_context):
    expected = {"matches": ["viking://resources/a.md"], "count": 1}
    viking_fs = SimpleNamespace(glob=AsyncMock(return_value=expected))

    class FakeVikingDB:
        async def filter(self, **_kwargs):
            raise AssertionError("plain glob should not load tags")

    service = FSService(viking_fs=viking_fs, vikingdb=FakeVikingDB())

    assert await service.glob("**/*.md", ctx=request_context) == expected
    assert viking_fs.glob.await_args.kwargs["extra_fields"] is None


@pytest.mark.asyncio
async def test_glob_filters_and_projects_tags_before_applying_node_limit(request_context):
    entries = [
        {"uri": "viking://resources/a.md", "isDir": False},
        {"uri": "viking://resources/b.md", "isDir": False},
        {"uri": "viking://resources/c.md", "isDir": False},
    ]
    viking_fs = SimpleNamespace(glob=AsyncMock(return_value={"matches": entries, "count": 3}))

    class FakeVikingDB:
        async def filter(self, **_kwargs):
            return [
                {"uri": "viking://resources/a.md", "level": 2, "search_tags": ["team=search"]},
                {
                    "uri": "viking://resources/b.md",
                    "level": 2,
                    "search_tags": ["team=search", "env=prod"],
                },
                {
                    "uri": "viking://resources/c.md",
                    "level": 2,
                    "search_tags": ["team=search", "env=prod"],
                },
            ]

    service = FSService(viking_fs=viking_fs, vikingdb=FakeVikingDB())
    result = await service.glob(
        "**/*.md",
        ctx=request_context,
        tags=["team=search", "env=prod"],
        node_limit=1,
    )

    assert result == {
        "matches": [
            {
                "uri": "viking://resources/b.md",
                "isDir": False,
                "tags": ["team=search", "env=prod"],
            }
        ],
        "count": 1,
    }
    assert viking_fs.glob.await_args.kwargs["extra_fields"] == []
    assert viking_fs.glob.await_args.kwargs["node_limit"] == 1
    assert viking_fs.glob.await_args.kwargs["tag_filter"] == {
        "op": "and",
        "conds": [
            {"op": "must", "field": "search_tags", "conds": ["team=search"]},
            {"op": "must", "field": "search_tags", "conds": ["env=prod"]},
        ],
    }


@pytest.mark.asyncio
async def test_grep_passes_tags_to_vikingfs_without_prequerying_vikingdb(request_context):
    viking_fs = SimpleNamespace(grep=AsyncMock(return_value={"matches": [], "count": 0}))

    class FakeVikingDB:
        async def filter(self, **_kwargs):
            raise AssertionError("tagged grep should not pre-query VikingDB")

    service = FSService(viking_fs=viking_fs, vikingdb=FakeVikingDB())
    await service.grep(
        "viking://resources",
        "needle",
        ctx=request_context,
        tags=["team=search", "env=prod"],
    )

    assert viking_fs.grep.await_args.kwargs["tag_filter"] == {
        "op": "and",
        "conds": [
            {"op": "must", "field": "search_tags", "conds": ["team=search"]},
            {"op": "must", "field": "search_tags", "conds": ["env=prod"]},
        ],
    }


@pytest.mark.asyncio
async def test_tagged_grep_reuses_tags_returned_by_viking_fs(request_context):
    matches = [
        {
            "uri": "viking://resources/a.md",
            "line": 1,
            "content": "needle",
            "tags": ["team=search", "env=prod"],
        }
    ]
    viking_fs = SimpleNamespace(grep=AsyncMock(return_value={"matches": matches, "count": 1}))

    class FakeVikingDB:
        async def filter(self, **_kwargs):
            raise AssertionError("tagged grep should reuse VikingFS tag projection")

    service = FSService(viking_fs=viking_fs, vikingdb=FakeVikingDB())
    result = await service.grep(
        "viking://resources",
        "needle",
        ctx=request_context,
        tags=["team=search", "env=prod"],
    )

    assert result["matches"] == matches


@pytest.mark.asyncio
async def test_ls_filters_and_paginates_before_reading_summaries(request_context, monkeypatch):
    entries = [
        {
            "uri": f"viking://resources/unmatched-{index:03d}.md",
            "isDir": False,
        }
        for index in range(256)
    ] + [
        {"uri": "viking://resources/b.md", "isDir": False},
        {"uri": "viking://resources/docs", "isDir": True},
        {"uri": "viking://resources/d.md", "isDir": False},
    ]

    async def fake_ls(*_args, offset=0, node_limit=None, **_kwargs):
        return entries[offset:] if node_limit is None else entries[offset : offset + node_limit]

    viking_fs = VikingFS(agfs=SimpleNamespace())
    monkeypatch.setattr(viking_fs, "_ensure_access", AsyncMock())
    monkeypatch.setattr(viking_fs, "_ls_original", AsyncMock(side_effect=fake_ls))
    summary = AsyncMock(
        side_effect=lambda uri, field, ctx: "L0 summary" if field == "abstract" else "L1 overview"
    )
    monkeypatch.setattr(viking_fs, "_read_directory_summary", summary)

    class FakeVikingDB:
        async def filter(self, **_kwargs):
            return [
                {
                    "uri": "viking://resources/b.md",
                    "level": 2,
                    "search_tags": ["team=search", "env=prod"],
                },
                {
                    "uri": "viking://resources/docs",
                    "level": 0,
                    "search_tags": ["team=search"],
                },
                {
                    "uri": "viking://resources/docs",
                    "level": 1,
                    "search_tags": ["env=prod", "team=search"],
                },
                {
                    "uri": "viking://resources/d.md",
                    "level": 2,
                    "search_tags": ["team=search", "env=prod"],
                },
            ]

    service = FSService(viking_fs=viking_fs, vikingdb=FakeVikingDB())
    result = await service.ls(
        "viking://resources",
        ctx=request_context,
        tags=["team=search", "env=prod"],
        node_limit=1,
        offset=1,
        include_abstract=True,
        include_overview=True,
    )

    assert result == ListingPage(
        entries=[
            {
                "uri": "viking://resources/docs",
                "isDir": True,
                "tags": ["team=search", "env=prod"],
                "abstract": "L0 summary",
                "overview": "L1 overview",
            }
        ],
        has_more=True,
    )
    summary.assert_has_awaits(
        [
            call("viking://resources/docs", "abstract", ctx=request_context),
            call("viking://resources/docs", "overview", ctx=request_context),
        ],
        any_order=True,
    )
    assert summary.await_count == 2


@pytest.mark.asyncio
async def test_tree_projects_directory_tags_before_pagination_and_summaries(
    request_context, monkeypatch
):
    directory = {"uri": "viking://resources/docs", "isDir": True}
    entries = [
        {"uri": "viking://resources/unmatched", "isDir": True},
        {"uri": "viking://resources/skipped", "isDir": True},
        directory,
    ]
    viking_fs = VikingFS(agfs=SimpleNamespace())
    monkeypatch.setattr(viking_fs, "tree", AsyncMock(return_value=entries))
    summary = AsyncMock(
        side_effect=lambda uri, field, ctx: "L0 summary" if field == "abstract" else "L1 overview"
    )
    monkeypatch.setattr(viking_fs, "_read_directory_summary", summary)

    class FakeVikingDB:
        async def filter(self, **_kwargs):
            return [
                {
                    "uri": "viking://resources/skipped",
                    "level": 0,
                    "search_tags": ["team=search", "env=prod"],
                },
                {"uri": "viking://resources/docs", "level": 0, "search_tags": ["team=search"]},
                {
                    "uri": "viking://resources/docs",
                    "level": 1,
                    "search_tags": ["env=prod", "team=search"],
                },
                {"uri": "viking://resources/docs", "level": 2, "search_tags": ["ignored=true"]},
            ]

    service = FSService(viking_fs=viking_fs, vikingdb=FakeVikingDB())
    result = await service.tree(
        "viking://resources",
        ctx=request_context,
        tags=["team=search", "env=prod"],
        node_limit=1,
        offset=1,
        include_abstract=True,
        include_overview=True,
    )

    assert result == ListingPage(
        entries=[
            {
                **directory,
                "tags": ["team=search", "env=prod"],
                "abstract": "L0 summary",
                "overview": "L1 overview",
            }
        ],
        has_more=False,
    )
    # Intermediate pages must not load summaries before tag filtering selects the final page.
    fetch_options = viking_fs.tree.await_args.kwargs
    assert fetch_options["output"] == "original"
    assert fetch_options["include_abstract"] is None
    assert fetch_options["include_overview"] is False
    summary.assert_has_awaits(
        [
            call(directory["uri"], "abstract", ctx=request_context),
            call(directory["uri"], "overview", ctx=request_context),
        ],
        any_order=True,
    )
    assert summary.await_count == 2


@pytest.mark.asyncio
async def test_resource_rm_enqueues_parent_delete_refresh_after_delete(
    request_context, monkeypatch
):
    viking_fs = _FakeVikingFS()
    service = FSService(viking_fs=viking_fs)
    enqueue_refresh = AsyncMock(return_value=(FreshnessAction.REFRESH_NOW, None))
    monkeypatch.setattr(fs_module, "enqueue_directory_refresh", enqueue_refresh)

    uri = "viking://resources/images/2026/06/10/不二周助_jpeg"
    result = await service.rm(
        uri,
        ctx=request_context,
        recursive=True,
        wait=True,
    )

    viking_fs._ensure_access.assert_awaited_once_with(uri, request_context, action=AclAction.MANAGE)
    assert viking_fs.rm_calls == [
        {"uri": uri, "recursive": True, "ctx": replace(request_context, bypass_acl=True)}
    ]
    enqueue_refresh.assert_awaited_once_with(
        "viking://resources/images/2026/06/10", 1, ctx=request_context
    )
    assert result["semantic_status"] == "queued"


@pytest.mark.asyncio
async def test_resource_rm_skips_parent_refresh_when_parent_is_gone(request_context, monkeypatch):
    """Refreshing a deleted parent would lock its sidecars and recreate it."""
    viking_fs = _FakeVikingFS(parent_exists=False)
    service = FSService(viking_fs=viking_fs)
    enqueue_refresh = AsyncMock(return_value=(FreshnessAction.REFRESH_NOW, None))
    monkeypatch.setattr(fs_module, "enqueue_directory_refresh", enqueue_refresh)

    uri = "viking://resources/deleted/sub/a.md"
    result = await service.rm(uri, ctx=request_context, wait=True)

    assert viking_fs.rm_calls == [
        {"uri": uri, "recursive": False, "ctx": replace(request_context, bypass_acl=True)}
    ]
    enqueue_refresh.assert_not_awaited()
    assert "semantic_root_uri" not in result


@pytest.mark.asyncio
async def test_resource_scope_rm_does_not_refresh_global_root(request_context, monkeypatch):
    service = FSService(viking_fs=_FakeVikingFS())
    enqueue_refresh = AsyncMock(return_value=(FreshnessAction.REFRESH_NOW, None))
    monkeypatch.setattr(fs_module, "enqueue_directory_refresh", enqueue_refresh)

    result = await service.rm(
        "viking://resources",
        ctx=request_context,
        recursive=True,
        wait=True,
    )

    enqueue_refresh.assert_not_awaited()
    assert "semantic_root_uri" not in result


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("uri", "deactivates"),
    [
        ("viking://resources/codeask/wiki", True),
        ("viking://resources/.watch_tasks.json", False),
    ],
)
async def test_resource_rm_deactivates_only_resource_watches(
    request_context, uri, deactivates, monkeypatch
):
    viking_fs = _FakeVikingFS()
    watch_manager = _FakeWatchManager()
    service = FSService(
        viking_fs=viking_fs,
        watch_manager=watch_manager,
    )
    enqueue_refresh = AsyncMock(return_value=(FreshnessAction.REFRESH_NOW, None))
    monkeypatch.setattr(fs_module, "enqueue_directory_refresh", enqueue_refresh)

    await service.rm(uri, ctx=request_context, recursive=deactivates)

    assert watch_manager.deactivate_calls == (
        [{"uri": uri, "account_id": "default"}] if deactivates else []
    )


@pytest.mark.asyncio
async def test_resource_mv_rolls_back_exact_watch_move_when_filesystem_fails(
    request_context, local_watch_fs_service, monkeypatch
):
    service, viking_fs, manager = local_watch_fs_service
    source, target = "viking://resources/source", "viking://resources/target"
    await viking_fs.write_file(source + "/doc.txt", "original", ctx=request_context)
    watch = await manager.create_task("source", to_uri=source)
    file_error = OSError("filesystem move failed")

    async def fail_after_watch_move(*args, **kwargs):
        assert (await manager.store.get_task(watch.task_id)).to_uri == target
        raise file_error

    monkeypatch.setattr(viking_fs, "mv", fail_after_watch_move)

    with pytest.raises(OSError) as raised:
        await service.mv(source, target, ctx=request_context)

    assert raised.value is file_error
    assert (await manager.store.get_task(watch.task_id)).to_uri == source
    assert await viking_fs.read_file(source + "/doc.txt", ctx=request_context) == "original"
    assert not await viking_fs.exists(target, ctx=request_context)


@pytest.mark.asyncio
async def test_resource_mv_preserves_both_filesystem_and_rollback_errors(request_context):
    file_error = OSError("filesystem move failed")
    rollback_error = RuntimeError("Watch rollback failed")
    viking_fs = _FakeVikingFS(mv_errors=[file_error])
    watch_manager = _FakeWatchManager()
    watch_manager.move_errors = [None, rollback_error]
    service = FSService(
        viking_fs=viking_fs,
        watch_manager=watch_manager,
    )
    with pytest.raises(RuntimeError) as raised:
        await service.mv(
            "viking://resources/source",
            "viking://resources/target",
            ctx=request_context,
        )

    assert raised.value is rollback_error
    assert raised.value.__cause__ is file_error


@pytest.fixture
async def local_watch_fs_service(local_fs_service):
    service, viking_fs = local_fs_service
    store = FileWatchStore(viking_fs)
    manager = WatchManager(store, WatchPathLocks(viking_fs))
    await manager.initialize()
    service._watch_manager = manager
    yield service, viking_fs, manager
    await manager.close()


@pytest.mark.asyncio
async def test_resource_mv_checks_watch_created_while_waiting_for_lock(
    request_context, local_watch_fs_service, monkeypatch
):
    service, viking_fs, manager = local_watch_fs_service
    source, target = "viking://resources/source", "viking://resources/target"
    await viking_fs.write_file(source + "/doc/new.txt", "new", ctx=request_context)
    await viking_fs.write_file(target + "/keep.txt", "keep", ctx=request_context)
    source_watch = await manager.create_task("source", to_uri=source + "/doc")
    waiting, release = asyncio.Event(), asyncio.Event()
    acquire = viking_fs._async_agfs.pathlock_acquire_batch
    pause = True

    async def acquire_after_watch(*args, **kwargs):
        nonlocal pause
        if pause:
            pause = False
            waiting.set()
            await release.wait()
        return await acquire(*args, **kwargs)

    monkeypatch.setattr(viking_fs._async_agfs, "pathlock_acquire_batch", acquire_after_watch)
    moving = asyncio.create_task(service.mv(source, target, ctx=request_context))
    try:
        await asyncio.wait_for(waiting.wait(), timeout=5)
        target_watch = await manager.create_task("target", to_uri=target + "/doc")
        release.set()
        with pytest.raises(ConflictError):
            await asyncio.wait_for(moving, timeout=5)
    finally:
        release.set()
        if not moving.done():
            moving.cancel()
        await asyncio.gather(moving, return_exceptions=True)

    assert await viking_fs.read_file(source + "/doc/new.txt", ctx=request_context) == "new"
    assert await viking_fs.read_file(target + "/keep.txt", ctx=request_context) == "keep"
    assert not await viking_fs.exists(target + "/doc/new.txt", ctx=request_context)
    assert not await viking_fs.exists(source + "/keep.txt", ctx=request_context)
    assert (await manager.store.get_task(source_watch.task_id)).to_uri == source + "/doc"
    assert (await manager.store.get_task(target_watch.task_id)).to_uri == target + "/doc"


@pytest.mark.asyncio
@pytest.mark.parametrize("target_preexisting", [False, True])
async def test_resource_mv_watch_write_failure_preserves_existing_target_files(
    request_context, local_watch_fs_service, monkeypatch, target_preexisting
):
    service, viking_fs, manager = local_watch_fs_service
    source, target = "viking://resources/source", "viking://resources/target"
    await viking_fs.write_file(source + "/doc/new.txt", "new", ctx=request_context)
    if target_preexisting:
        await viking_fs.write_file(target + "/keep.txt", "keep", ctx=request_context)
    watch = await manager.create_task("source", to_uri=source + "/doc")
    write = viking_fs.write_file_bytes
    failure = OSError("Watch metadata write failed")

    async def fail_watch_write(uri, *args, **kwargs):
        if uri == FileWatchStore.STORAGE_TMP_URI:
            raise failure
        return await write(uri, *args, **kwargs)

    monkeypatch.setattr(viking_fs, "write_file_bytes", fail_watch_write)
    with pytest.raises(OSError) as raised:
        await service.mv(source, target, ctx=request_context)
    assert raised.value is failure
    assert await viking_fs.read_file(source + "/doc/new.txt", ctx=request_context) == "new"
    if target_preexisting:
        assert await viking_fs.read_file(target + "/keep.txt", ctx=request_context) == "keep"
    else:
        assert not await viking_fs.exists(target, ctx=request_context)
    assert (await manager.store.get_task(watch.task_id)).to_uri == source + "/doc"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "name,suffix",
    [
        pytest.param(".path.ovlock", "/", id="/-.path.ovlock"),
        pytest.param(".path.ovlock", "/child/notes.md", id="/child/notes.md-.path.ovlock"),
        pytest.param(".exact.ovlock.", "", id="-.exact.ovlock."),
        pytest.param(".exact.ovlock.probe.md", "", id="-.exact.ovlock.probe.md"),
        pytest.param(
            ".exact.ovlock.notes.md.0123abcd", "/child", id="/child-.exact.ovlock.notes.md.0123abcd"
        ),
        pytest.param(".redirect.json", "", id="-.redirect.json"),
        pytest.param(".sync_log.json", "/child", id="/child-.sync_log.json"),
    ],
)
async def test_mkdir_cp_mv_reject_storage_internal_names(request_context, name, suffix):
    viking_fs = _FakeVikingFS(events=[])
    service = FSService(viking_fs=viking_fs)
    target = f"viking://resources/project/{name}{suffix}"
    viking_fs.exists = AsyncMock()
    viking_fs.mkdir = AsyncMock()

    with pytest.raises(InvalidArgumentError, match="storage internal name"):
        await service.mkdir(target, ctx=request_context)
    with pytest.raises(InvalidArgumentError, match="storage internal name"):
        await service.cp("viking://resources/project/a.md", target, False, ctx=request_context)
    with pytest.raises(InvalidArgumentError, match="storage internal name"):
        await service.mv("viking://resources/project/a.md", target, ctx=request_context)
    assert viking_fs.mv_calls == []
    assert viking_fs.cp_calls == []
    viking_fs.exists.assert_not_called()
    viking_fs.mkdir.assert_not_called()


async def test_resource_mv_without_watch_manager_moves_resource_directly(
    request_context, monkeypatch
):
    events = []
    viking_fs = _FakeVikingFS(events=events)
    service = FSService(viking_fs=viking_fs)
    refresh_calls = []

    async def enqueue_refresh(uri, count, *, ctx):
        events.append(("refresh", uri))
        refresh_calls.append((uri, count, ctx))

    monkeypatch.setattr(fs_module, "enqueue_directory_refresh", enqueue_refresh)

    await service.mv(
        "viking://resources/codeask/wiki",
        "viking://resources/archive/wiki",
        ctx=request_context,
    )

    assert viking_fs.mv_calls == [
        {
            "from_uri": "viking://resources/codeask/wiki",
            "to_uri": "viking://resources/archive/wiki",
            "ctx": replace(request_context, bypass_acl=True),
        }
    ]
    assert refresh_calls == [
        ("viking://resources/archive", 1, request_context),
        ("viking://resources/codeask", 1, request_context),
    ]
    assert [event[0] for event in events] == ["lock", "mv", "unlock", "refresh", "refresh"]


@pytest.mark.asyncio
async def test_resource_mv_watch_control_file_skips_parent_refresh(request_context, monkeypatch):
    viking_fs = _FakeVikingFS(is_dir=False)
    service = FSService(
        viking_fs=viking_fs,
        watch_manager=_FakeWatchManager(),
    )
    enqueue_refresh = AsyncMock(return_value=(FreshnessAction.REFRESH_NOW, None))
    monkeypatch.setattr(fs_module, "enqueue_directory_refresh", enqueue_refresh)

    await service.mv(
        "viking://resources/.watch_tasks.json",
        "viking://resources/watch-tasks-backup.json",
        ctx=request_context,
    )

    enqueue_refresh.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["mv", "cp"])
async def test_resource_transfer_moves_or_preserves_its_watch(
    request_context, local_watch_fs_service, operation, monkeypatch
):
    service, viking_fs, manager = local_watch_fs_service
    source, target = "viking://resources/source/wiki", "viking://resources/archive/wiki"
    await viking_fs.write_file(source + "/doc.txt", "content", ctx=request_context)
    await viking_fs.mkdir("viking://resources/archive", ctx=request_context, exist_ok=True)
    watch = await manager.create_task("source", to_uri=source)
    enqueue_refresh = AsyncMock(return_value=(FreshnessAction.REFRESH_NOW, None))
    monkeypatch.setattr(fs_module, "enqueue_directory_refresh", enqueue_refresh)
    result = await getattr(service, operation)(
        source.replace("resources/", "resources//"),
        target.replace("resources/", "resources//"),
        ctx=request_context,
        **({"recursive": True} if operation == "cp" else {}),
    )

    assert await viking_fs.read_file(target + "/doc.txt", ctx=request_context) == "content"
    assert await viking_fs.exists(source + "/doc.txt", ctx=request_context) is (operation == "cp")
    assert (await manager.store.get_task(watch.task_id)).to_uri == (
        target if operation == "mv" else source
    )
    assert len(await manager.store.list_tasks(WatchAuthority())) == 1
    if operation == "cp":
        assert result["from"] == source
        assert result["to"] == target
        assert result["semantic_root_uri"] == "viking://resources/archive"
        assert result["semantic_status"] == "queued"


@pytest.mark.asyncio
async def test_resource_cp_refresh_failure_does_not_roll_back_copy(
    request_context, local_fs_service, monkeypatch
):
    service, viking_fs = local_fs_service
    source = "viking://resources/source.md"
    target = "viking://resources/archive/copied.md"
    await viking_fs.write_file(source, "original content", ctx=request_context)
    await viking_fs.mkdir("viking://resources/archive", ctx=request_context)
    enqueue_refresh = AsyncMock(return_value=(FreshnessAction.REFRESH_NOW, "queue unavailable"))
    monkeypatch.setattr(fs_module, "enqueue_directory_refresh", enqueue_refresh)

    result = await service.cp(source, target, recursive=False, ctx=request_context)

    assert await viking_fs.read_file(source, ctx=request_context) == "original content"
    assert await viking_fs.read_file(target, ctx=request_context) == "original content"
    assert result["semantic_status"] == "failed"
    assert result["semantic_error"] == "queue unavailable"


@pytest.mark.asyncio
async def test_resource_cp_finishes_transfer_and_refresh_after_caller_cancel(
    request_context, monkeypatch
):
    source = "viking://resources/source.md"
    target = "viking://resources/archive/copied.md"
    started = asyncio.Event()
    release = asyncio.Event()
    completed = asyncio.Event()
    viking_fs = _FakeVikingFS(is_dir=False)

    async def blocked_cp(from_uri, to_uri, recursive=False, ctx=None, lease_ref=None):
        del from_uri, to_uri, recursive, ctx, lease_ref
        started.set()
        await release.wait()
        completed.set()
        return {"operation_id": "copy-cancel"}

    viking_fs.cp = blocked_cp
    service = FSService(viking_fs=viking_fs)
    enqueue_refresh = AsyncMock(return_value=(FreshnessAction.REFRESH_NOW, None))
    monkeypatch.setattr(fs_module, "enqueue_directory_refresh", enqueue_refresh)

    task = asyncio.create_task(service.cp(source, target, recursive=False, ctx=request_context))
    try:
        await asyncio.wait_for(started.wait(), timeout=5)
        task.cancel()
        await asyncio.sleep(0)
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, timeout=5)
    finally:
        release.set()
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)

    assert completed.is_set()
    enqueue_refresh.assert_awaited_once()


@pytest.mark.asyncio
async def test_resource_cp_finishes_inflight_refresh_after_caller_cancel(
    request_context, monkeypatch
):
    source = "viking://resources/source.md"
    target = "viking://resources/archive/copied.md"
    refresh_started = asyncio.Event()
    release_refresh = asyncio.Event()
    refresh_completed = asyncio.Event()
    service = FSService(viking_fs=_FakeVikingFS(is_dir=False))

    async def blocked_refresh(uri, count, *, ctx):
        del uri, count, ctx
        refresh_started.set()
        await release_refresh.wait()
        refresh_completed.set()
        return FreshnessAction.REFRESH_NOW, None

    monkeypatch.setattr(fs_module, "enqueue_directory_refresh", blocked_refresh)
    task = asyncio.create_task(service.cp(source, target, recursive=False, ctx=request_context))
    try:
        await asyncio.wait_for(refresh_started.wait(), timeout=5)
        task.cancel()
        await asyncio.sleep(0)
        release_refresh.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, timeout=5)
    finally:
        release_refresh.set()
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)

    assert refresh_completed.is_set()


@pytest.mark.asyncio
async def test_resource_mv_finishes_transfer_and_refresh_after_caller_cancel(
    request_context, monkeypatch
):
    source = "viking://resources/source.md"
    target = "viking://resources/archive/moved.md"
    started = asyncio.Event()
    release = asyncio.Event()
    completed = asyncio.Event()
    viking_fs = _FakeVikingFS(is_dir=False)

    async def blocked_mv(from_uri, to_uri, ctx=None, lease_ref=None):
        del from_uri, to_uri, ctx, lease_ref
        started.set()
        await release.wait()
        completed.set()

    viking_fs.mv = blocked_mv
    service = FSService(viking_fs=viking_fs)
    enqueue_refresh = AsyncMock(return_value=(FreshnessAction.REFRESH_NOW, None))
    monkeypatch.setattr(fs_module, "enqueue_directory_refresh", enqueue_refresh)

    task = asyncio.create_task(service.mv(source, target, ctx=request_context))
    try:
        await asyncio.wait_for(started.wait(), timeout=5)
        task.cancel()
        await asyncio.sleep(0)
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, timeout=5)
    finally:
        release.set()
        if not task.done():
            task.cancel()
        await asyncio.gather(task, return_exceptions=True)

    assert completed.is_set()
    assert enqueue_refresh.await_count == 2


@pytest.mark.asyncio
async def test_copy_under_memory_namespace_root_skips_category_refresh(
    request_context, monkeypatch
):
    viking_fs = _FakeVikingFS(is_dir=False)
    service = FSService(viking_fs=viking_fs)
    enqueue_refresh = AsyncMock(return_value=(FreshnessAction.REFRESH_NOW, None))
    monkeypatch.setattr(fs_module, "enqueue_directory_refresh", enqueue_refresh)

    result = await service.cp(
        "viking://user/ryoma/memories/source.md",
        "viking://user/ryoma/memories/copied.md",
        recursive=False,
        ctx=request_context,
    )

    enqueue_refresh.assert_not_awaited()
    assert "semantic_root_uri" not in result


@pytest.mark.asyncio
@pytest.mark.parametrize("recursive", [False, True])
async def test_file_only_transfer_rebuild_uses_fresh_semantic_processing(
    request_context,
    monkeypatch,
    recursive,
):
    service = FSService(viking_fs=_FakeVikingFS())
    queue_manager = _FakeQueueManager()
    monkeypatch.setattr(
        "openviking.service.fs_service.get_queue_manager",
        lambda: queue_manager,
    )
    target = (
        "viking://resources/archive/copied" if recursive else "viking://resources/archive/copied.md"
    )
    root = target if recursive else "viking://resources/archive"

    status = await service._enqueue_transfer_rebuild(
        root_uri=root,
        target_uri=target,
        recursive=recursive,
        context_type="resource",
        ctx=request_context,
    )

    assert status == "queued"
    msg = queue_manager.messages[0]
    assert msg.uri == root
    assert msg.recursive is recursive
    assert msg.changes is None if recursive else msg.changes == {"added": [target]}
    assert msg.generation_trigger == "content_transfer_rebuild"


@pytest.mark.asyncio
async def test_resource_rm_does_not_refresh_parent_if_resource_delete_fails(
    request_context, monkeypatch
):
    delete_error = RuntimeError("delete failed")
    viking_fs = _FakeVikingFS(rm_error=delete_error)
    service = FSService(viking_fs=viking_fs)
    enqueue_refresh = AsyncMock(return_value=(FreshnessAction.REFRESH_NOW, None))
    monkeypatch.setattr(fs_module, "enqueue_directory_refresh", enqueue_refresh)

    with pytest.raises(RuntimeError, match="delete failed"):
        await service.rm(
            "viking://resources/images/2026/06/10/yueqian_jpeg",
            ctx=request_context,
            recursive=True,
        )

    enqueue_refresh.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("recursive", [False, True])
@pytest.mark.parametrize("wait", [False, True])
async def test_resource_rm_skips_memory_reference_cleanup(
    request_context,
    monkeypatch,
    recursive,
    wait,
):
    viking_fs = _FakeVikingFS(is_dir=recursive)
    service = FSService(viking_fs=viking_fs)
    enqueue_refresh = AsyncMock(return_value=(FreshnessAction.MARK_PENDING, None))
    monkeypatch.setattr(fs_module, "enqueue_directory_refresh", enqueue_refresh)

    uri = "viking://resources/images/2026/06/11/不二周助_jpeg"
    result = await service.rm(uri, ctx=request_context, recursive=recursive, wait=wait)

    assert "memory_cleanup" not in result
    assert viking_fs.rm_calls[0]["uri"] == uri
    assert viking_fs.rm_calls[0]["recursive"] is recursive
    enqueue_refresh.assert_awaited_once()
    assert result["semantic_status"] == "deferred"


@pytest.mark.asyncio
async def test_system_mkdir_skips_semantic_sidecar_and_vectorization(request_context):
    uri = "viking://system/memory/memory_templates/custom/demo"
    viking_fs = SimpleNamespace(_ensure_access=AsyncMock(), mkdir=AsyncMock())
    _with_pathlock(viking_fs)
    service = FSService(viking_fs=viking_fs)

    await service.mkdir(uri, ctx=request_context)

    viking_fs._ensure_access.assert_awaited_once()
    viking_fs.mkdir.assert_awaited_once_with(uri, ctx=request_context, lease_ref=ANY)


@pytest.mark.asyncio
async def test_system_rm_skips_vector_and_semantic_work(request_context):
    uri = "viking://system/memory/memory_templates/custom/demo.md"
    viking_fs = SimpleNamespace(
        _ensure_access=AsyncMock(),
        rm=AsyncMock(return_value={"estimated_deleted_count": 0}),
    )
    service = FSService(viking_fs=viking_fs)

    result = await service._rm(uri, ctx=request_context)

    viking_fs.rm.assert_awaited_once_with(
        uri,
        recursive=False,
        ctx=replace(request_context, bypass_acl=True),
        no_vector=True,
    )
    assert result["semantic_status"] == "skipped"
    assert result["vector_status"] == "skipped"


@pytest.mark.asyncio
async def test_system_stat_suppresses_vector_fields(request_context, local_fs_service):
    service, viking_fs = local_fs_service
    uri = "viking://system/memory/memory_templates/custom"
    ctx = replace(request_context, role=Role.ROOT)
    await viking_fs.mkdir(uri, ctx=ctx)
    count = AsyncMock(return_value=3)
    viking_fs.vector_store = SimpleNamespace(count=count)

    result = await service.stat(uri, ctx=ctx)

    assert result["uri"] == uri
    assert result["isDir"] is True
    assert "count" not in result
    count.assert_not_awaited()


@pytest.mark.asyncio
async def test_copy_to_system_uses_physical_file_strategy(request_context):
    source = "viking://resources/project/demo.md"
    target = "viking://system/memory/memory_templates/custom/demo.md"
    viking_fs = SimpleNamespace(
        cp=AsyncMock(return_value={"from": source, "to": target, "recursive": False}),
    )
    _with_pathlock(viking_fs)
    service = FSService(viking_fs=viking_fs)

    result = await service.cp(source, target, recursive=False, ctx=request_context)

    viking_fs.cp.assert_awaited_once_with(
        source,
        target,
        recursive=False,
        ctx=request_context,
        maintain_vectors=False,
        copy_semantic_sidecars=False,
        lease_ref=ANY,
    )
    assert result["semantic_status"] == "skipped"
    assert result["vector_status"] == "skipped"


@pytest.mark.asyncio
async def test_indexed_move_preserves_native_vector_transfer(request_context):
    source = "viking://resources/source/demo.md"
    target = "viking://resources/target/demo.md"
    viking_fs = SimpleNamespace(
        _ensure_access=AsyncMock(), _ensure_destination_access=AsyncMock(), mv=AsyncMock()
    )
    _with_pathlock(viking_fs)
    service = FSService(viking_fs=viking_fs)
    service._refresh_move_parents = AsyncMock()

    await service.mv(source, target, ctx=request_context)

    viking_fs._ensure_access.assert_awaited_once_with(
        source, request_context, action=AclAction.MANAGE
    )
    viking_fs._ensure_destination_access.assert_awaited_once_with(target, request_context)
    viking_fs.mv.assert_awaited_once_with(
        source, target, ctx=replace(request_context, bypass_acl=True), lease_ref=ANY
    )
    service._refresh_move_parents.assert_awaited_once_with(
        from_uri=source,
        to_uri=target,
        ctx=request_context,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["cp", "mv"])
async def test_transfer_to_registered_memory_template_is_rejected(request_context, operation):
    source = "viking://resources/project/demo.yaml"
    target = "viking://system/memory/memory_templates/custom/profile.yaml"
    viking_fs = SimpleNamespace(cp=AsyncMock(), mv=AsyncMock())
    _with_pathlock(viking_fs)
    service = FSService(viking_fs=viking_fs)

    with pytest.raises(InvalidArgumentError, match="must be updated through write"):
        if operation == "cp":
            await service.cp(source, target, recursive=False, ctx=request_context)
        else:
            await service.mv(source, target, ctx=request_context)

    getattr(viking_fs, operation).assert_not_awaited()


@pytest.mark.asyncio
async def test_move_to_system_deletes_source_vectors_without_target_index(
    monkeypatch,
    request_context,
):
    source = "viking://resources/project/demo.md"
    target = "viking://system/memory/memory_templates/custom/demo.md"
    viking_fs = SimpleNamespace(
        _ensure_access=AsyncMock(), _ensure_destination_access=AsyncMock(), mv=AsyncMock()
    )
    _with_pathlock(viking_fs)
    service = FSService(viking_fs=viking_fs)
    refresh = AsyncMock()
    monkeypatch.setattr(service, "_refresh_move_parents", refresh)

    await service.mv(source, target, ctx=request_context)

    viking_fs.mv.assert_awaited_once_with(
        source,
        target,
        ctx=replace(request_context, bypass_acl=True),
        vector_mode="delete_source",
        copy_semantic_sidecars=False,
        lease_ref=ANY,
    )
    refresh.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("sidecar_name", [".abstract.md", ".overview.md"])
async def test_copy_to_system_rejects_semantic_sidecar_target(
    request_context,
    sidecar_name,
):
    source = "viking://resources/project/demo.md"
    target = f"viking://system/memory/memory_templates/custom/{sidecar_name}"
    viking_fs = SimpleNamespace(cp=AsyncMock())
    service = FSService(viking_fs=viking_fs)

    with pytest.raises(InvalidArgumentError, match="semantic sidecars are not supported"):
        await service.cp(source, target, recursive=False, ctx=request_context)

    viking_fs.cp.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("sidecar_name", [".abstract.md", ".overview.md"])
async def test_move_to_system_rejects_semantic_sidecar_target(
    request_context,
    sidecar_name,
):
    source = "viking://resources/project/demo.md"
    target = f"viking://system/memory/memory_templates/custom/{sidecar_name}"
    viking_fs = SimpleNamespace(mv=AsyncMock())
    service = FSService(viking_fs=viking_fs)

    with pytest.raises(InvalidArgumentError, match="semantic sidecars are not supported"):
        await service.mv(source, target, ctx=request_context)

    viking_fs.mv.assert_not_awaited()


@pytest.mark.asyncio
async def test_move_target_refresh_failure_does_not_roll_back_physical_move(
    request_context, local_fs_service
):
    service, viking_fs = local_fs_service
    source = "viking://system/memory/memory_templates/custom/demo.md"
    target = "viking://resources/project/demo.md"
    ctx = replace(request_context, role=Role.ROOT)
    await viking_fs.write_file(source, "template content", ctx=ctx)
    await viking_fs.mkdir("viking://resources/project", ctx=ctx)
    service._enqueue_transfer_rebuild = AsyncMock(side_effect=RuntimeError("queue unavailable"))

    await service.mv(source, target, ctx=ctx)

    assert not await viking_fs.exists(source, ctx=ctx)
    assert await viking_fs.read_file(target, ctx=ctx) == "template content"
    service._enqueue_transfer_rebuild.assert_awaited_once()


@pytest.mark.asyncio
async def test_system_grep_and_glob_force_filesystem_implementation(request_context):
    uri = "viking://system/memory/memory_templates/custom"
    viking_fs = SimpleNamespace(
        _ensure_access=AsyncMock(),
        grep=AsyncMock(return_value={"matches": []}),
        glob=AsyncMock(return_value={"matches": []}),
    )
    service = FSService(viking_fs=viking_fs)

    await service.grep(uri, "demo", ctx=request_context)
    await service.glob("*.md", uri=uri, ctx=request_context)

    assert viking_fs.grep.await_args.kwargs["force_fs"] is True
    assert viking_fs.glob.await_args.kwargs["force_fs"] is True


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["grep_tags", "glob_tags", "glob_vector_fields"])
async def test_system_file_search_rejects_index_features(request_context, operation):
    uri = "viking://system/memory/memory_templates/custom"
    viking_fs = SimpleNamespace(
        _ensure_access=AsyncMock(),
        grep=AsyncMock(return_value={"matches": []}),
        glob=AsyncMock(return_value={"matches": []}),
    )
    service = FSService(viking_fs=viking_fs)

    with pytest.raises(InvalidArgumentError, match="not supported"):
        if operation == "grep_tags":
            await service.grep(uri, "demo", ctx=request_context, include_tags=True)
        elif operation == "glob_tags":
            await service.glob("*.md", uri=uri, ctx=request_context, tags=["team=search"])
        else:
            await service.glob("*.md", uri=uri, ctx=request_context, extra_fields=["id"])

    viking_fs.grep.assert_not_awaited()
    viking_fs.glob.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["abstract", "overview"])
async def test_system_rejects_semantic_sidecar_reads(request_context, operation):
    uri = "viking://system/memory/memory_templates/custom/demo.md"
    viking_fs = SimpleNamespace(
        _ensure_access=AsyncMock(),
        abstract=AsyncMock(),
        overview=AsyncMock(),
    )
    service = FSService(viking_fs=viking_fs)

    with pytest.raises(InvalidArgumentError, match=f"{operation} is not supported"):
        await getattr(service, operation)(uri, ctx=request_context)

    getattr(viking_fs, operation).assert_not_awaited()


@pytest.mark.asyncio
async def test_transfer_waits_for_running_watch_then_proceeds(request_context, monkeypatch):
    monkeypatch.setattr("openviking.service.fs_service.WATCH_BUSY_POLL_SECONDS", 0)
    viking_fs = _FakeVikingFS()
    watch_manager = _FakeWatchManager()
    watch_manager.running = [True, True]
    service = FSService(viking_fs=viking_fs, watch_manager=watch_manager)
    enqueue_refresh = AsyncMock(return_value=(FreshnessAction.REFRESH_NOW, None))
    monkeypatch.setattr(fs_module, "enqueue_directory_refresh", enqueue_refresh)

    await service.mv(
        "viking://resources/codeask/wiki", "viking://resources/archive/wiki", ctx=request_context
    )

    assert watch_manager.running == []
    assert viking_fs._async_agfs.held == 0
    assert len(viking_fs.mv_calls) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("operation", ["mv", "cp", "rm", "mkdir"])
async def test_fs_operation_reports_retryable_busy_while_watch_keeps_running(
    request_context, monkeypatch, operation
):
    monkeypatch.setattr("openviking.service.fs_service.WATCH_BUSY_WAIT_SECONDS", 0)
    viking_fs = _FakeVikingFS()
    viking_fs.mkdir = AsyncMock()
    watch_manager = _FakeWatchManager()
    watch_manager.has_running_overlap = AsyncMock(return_value=True)
    service = FSService(viking_fs=viking_fs, watch_manager=watch_manager)
    source, target = "viking://resources/codeask/wiki", "viking://resources/archive/wiki"

    with pytest.raises(ResourceBusyError) as raised:
        if operation == "mv":
            await service.mv(source, target, ctx=request_context)
        elif operation == "cp":
            await service.cp(source, target, recursive=True, ctx=request_context)
        elif operation == "rm":
            await service.rm(source, ctx=request_context, recursive=True)
        else:
            await service.mkdir(target, ctx=request_context)

    assert raised.value.conflict_type == "watch_running"
    assert raised.value.retryable is True
    assert viking_fs._async_agfs.held == 0
    assert viking_fs.mv_calls == viking_fs.cp_calls == viking_fs.rm_calls == []
    viking_fs.mkdir.assert_not_awaited()


@pytest.fixture
def local_fs_service(tmp_path):
    viking_fs = local_viking_fs(tmp_path / "agfs")
    return FSService(viking_fs=viking_fs), viking_fs


@pytest.mark.asyncio
async def test_local_mkdir_existing_directory_preserves_initialization(
    request_context, local_fs_service, monkeypatch
):
    service, viking_fs = local_fs_service
    uri = "viking://resources/new_directory"
    vectorize = AsyncMock()
    monkeypatch.setattr(fs_module, "vectorize_directory_meta", vectorize)

    await viking_fs.mkdir(uri, ctx=request_context)
    abstract_uri = f"{uri}/.abstract.md"
    await viking_fs._async_agfs.write(
        viking_fs._uri_to_path(abstract_uri, ctx=request_context),
        b"# original description",
        auto_pathlock=False,
    )
    original_abstract = await viking_fs.read_file(abstract_uri, ctx=request_context)
    acquire = AsyncMock(wraps=viking_fs._async_agfs.pathlock_acquire_batch)
    monkeypatch.setattr(viking_fs._async_agfs, "pathlock_acquire_batch", acquire)

    with pytest.raises(AGFSAlreadyExistsError):
        await service.mkdir(uri, ctx=request_context, description="replacement description")

    acquire.assert_not_awaited()
    assert await viking_fs.read_file(abstract_uri, ctx=request_context) == original_abstract
    vectorize.assert_not_awaited()


@pytest.mark.asyncio
async def test_transfer_into_missing_parent_fails_without_creating_it(
    request_context, local_fs_service
):
    service, viking_fs = local_fs_service
    await viking_fs.write_file("viking://resources/a.md", "a", ctx=request_context)

    with pytest.raises(NotFoundError):
        await service.mv(
            "viking://resources/a.md", "viking://resources/missing/a.md", ctx=request_context
        )

    assert not await viking_fs.exists("viking://resources/missing", ctx=request_context)
    assert await viking_fs.read_file("viking://resources/a.md", ctx=request_context) == "a"


@pytest.mark.asyncio
async def test_rm_of_missing_path_does_not_create_it(request_context, local_fs_service):
    service, viking_fs = local_fs_service
    await viking_fs.mkdir("viking://resources", ctx=request_context)

    await service.rm("viking://resources/gone/leaf.md", ctx=request_context, recursive=True)
    assert not await viking_fs.exists("viking://resources/gone", ctx=request_context)


@pytest.mark.parametrize("error, visible, reads", [(0, True, 4), (0, False, 3), (1, False, 2)])
async def test_directory_index_visibility(monkeypatch, request_context, error, visible, reads):
    uri = "viking://resources/output"
    fs = FSService()
    vfs = AsyncMock(_uri_to_path=lambda uri, **_: uri)
    vfs.stat.return_value = {"isDir": True}
    vfs.read_file.side_effect = FileNotFoundError()
    monkeypatch.setattr(fs, "_viking_fs", vfs)
    records = AsyncMock(return_value=[])
    monkeypatch.setattr(fs, "_directory_index_records", records)
    monkeypatch.setattr(
        fs, "_wait_for_refresh", AsyncMock(return_value={"Embedding": {"error_count": error}})
    )
    monkeypatch.setattr(fs_module, "vectorize_directory_meta", AsyncMock(return_value={0}))
    monkeypatch.setattr(fs_module, "_DIRECTORY_INDEX_VISIBILITY_POLL_SECONDS", 0)
    monkeypatch.setattr(
        fs_module, "_DIRECTORY_INDEX_VISIBILITY_TIMEOUT_SECONDS", 60 if visible else 0
    )
    if visible:
        records.side_effect = [[], [], [], [{"level": 0}]]
        result = await fs.ensure_directory_index(uri, request_context, "Output")
        assert result["indexed_levels"] == [0] and result["vector_status"] == "complete"
    else:
        message = "processing failed" if error else "is not readable"
        with pytest.raises(fs_module.OpenVikingError, match=message):
            await fs.ensure_directory_index(uri, request_context, "Output")
    assert records.await_count == reads
