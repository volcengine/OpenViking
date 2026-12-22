# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Tests for the temp bucket upload store and day-bucket cleanup."""

import json
import time
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.server import temp_upload_store
from openviking.server.config import ServerConfig, TempUploadConfig
from openviking.server.identity import RequestContext, Role
from openviking.service.filesystem.directory_expire.calendar import CalendarCleanup
from openviking.service.filesystem.directory_expire.scopes import ScopeStats
from openviking.service.filesystem.directory_expire.temp import TempBucketCleanup
from openviking.service.filesystem.service import FSService
from openviking_cli.exceptions import PermissionDeniedError
from openviking_cli.session.user_id import UserIdentifier
from tests.utils.watch_fixtures import local_viking_fs


class _UploadFile:
    filename = "upload.md"

    def __init__(self, chunks: list[bytes]):
        self._chunks = iter(chunks)

    async def read(self, _size: int) -> bytes:
        return next(self._chunks, b"")


def _ctx(user_id: str = "alice") -> RequestContext:
    return RequestContext(user=UserIdentifier("account-a", user_id), role=Role.USER)


@pytest.mark.asyncio
async def test_save_local_writes_owner_metadata(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    config = SimpleNamespace(
        storage=SimpleNamespace(get_upload_temp_dir=lambda: tmp_path),
        temp_upload=SimpleNamespace(ttl_seconds=3600, shared_max_size_bytes=1024),
    )
    monkeypatch.setattr(temp_upload_store, "get_openviking_config", lambda: config)
    store = temp_upload_store.TempUploadStore(config)
    ctx = _ctx()

    temp_file_id = await store.save_upload(_UploadFile([b"hello ", b"world"]), "local", ctx)

    assert (tmp_path / temp_file_id).read_bytes() == b"hello world"
    meta = json.loads((tmp_path / f"{temp_file_id}.ov_upload.meta").read_text())
    assert meta["account"] == "account-a"
    assert meta["user"] == "alice"
    resolved = await store.resolve_for_consume(temp_file_id, ctx)
    assert resolved.local_path == str(tmp_path / temp_file_id)


@pytest.mark.asyncio
async def test_resolve_local_rejects_other_user(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    config = SimpleNamespace(
        storage=SimpleNamespace(get_upload_temp_dir=lambda: tmp_path),
        temp_upload=SimpleNamespace(ttl_seconds=3600, shared_max_size_bytes=1024),
    )
    monkeypatch.setattr(temp_upload_store, "get_openviking_config", lambda: config)
    store = temp_upload_store.TempUploadStore(config)
    temp_file_id = await store.save_upload(_UploadFile([b"secret"]), "local", _ctx("alice"))

    with pytest.raises(PermissionDeniedError):
        await store.resolve_for_consume(temp_file_id, _ctx("bob"))


@pytest.mark.asyncio
async def test_save_shared_uses_day_bucket_and_owner_metadata(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    vfs = local_viking_fs(tmp_path / "agfs")
    monkeypatch.setattr(temp_upload_store, "get_viking_fs", lambda: vfs)
    monkeypatch.setattr(
        temp_upload_store.TempUploadStore,
        "_maybe_trigger_temp_cleanup",
        AsyncMock(),
    )
    store = temp_upload_store.TempUploadStore(
        ServerConfig(temp_upload=TempUploadConfig(ttl_seconds=2 * 24 * 3600))
    )
    ctx = _ctx()

    temp_file_id = await store.save_upload(_UploadFile([b"hello"]), "shared", ctx)

    upload_id = temp_file_id.removeprefix("shared_")
    day, nonce = upload_id.split("-", 1)
    directory = f"viking://buckets/temp/alice/{day[:4]}/{day[4:6]}/{day[6:8]}/up-{nonce}"
    assert await vfs.read_file_bytes(f"{directory}/content", ctx=ctx) == b"hello"
    meta = json.loads(await vfs.read_file(f"{directory}/meta", ctx=ctx))
    assert meta["account"] == "account-a"
    assert meta["user"] == "alice"
    assert meta["storage_uri"] == f"{directory}/content"

    reference = await store.resolve_shared_reference(temp_file_id, ctx)
    assert reference is not None
    assert reference.user_id == "alice"
    assert reference.content_uri == f"{directory}/content"
    with pytest.raises(PermissionDeniedError):
        await store.resolve_shared_reference(temp_file_id, _ctx("bob"))


@pytest.mark.asyncio
async def test_shared_upload_chunks_round_trip(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    vfs = local_viking_fs(tmp_path / "agfs")
    monkeypatch.setattr(temp_upload_store, "get_viking_fs", lambda: vfs)
    monkeypatch.setattr(
        temp_upload_store.TempUploadStore,
        "_maybe_trigger_temp_cleanup",
        AsyncMock(),
    )
    monkeypatch.setattr(temp_upload_store, "_SHARED_STORAGE_CHUNK_SIZE", 8)
    store = temp_upload_store.TempUploadStore(ServerConfig())
    ctx = _ctx()
    content = b"0123456789abcdefXYZ"

    temp_file_id = await store.save_upload(
        _UploadFile([content[:10], content[10:]]), "shared", ctx
    )
    upload_id = temp_file_id.removeprefix("shared_")
    day, nonce = upload_id.split("-", 1)
    directory = f"viking://buckets/temp/alice/{day[:4]}/{day[4:6]}/{day[6:8]}/up-{nonce}"
    assert await vfs.read_file_bytes(f"{directory}/content/0", ctx=ctx) == content[:8]
    assert await vfs.read_file_bytes(f"{directory}/content/1", ctx=ctx) == content[8:16]
    assert await vfs.read_file_bytes(f"{directory}/content/2", ctx=ctx) == content[16:]

    resolved = await store.resolve_for_consume(temp_file_id, ctx)
    try:
        assert Path(resolved.local_path).read_bytes() == content
    finally:
        await resolved.cleanup()


@pytest.mark.asyncio
async def test_hold_pack_uploads_locks_day_bucket_and_records_task(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    vfs = local_viking_fs(tmp_path / "agfs")
    monkeypatch.setattr(temp_upload_store, "get_viking_fs", lambda: vfs)
    monkeypatch.setattr(
        temp_upload_store.TempUploadStore,
        "_maybe_trigger_temp_cleanup",
        AsyncMock(),
    )
    store = temp_upload_store.TempUploadStore(ServerConfig())
    ctx = _ctx()
    temp_file_id = await store.save_upload(_UploadFile([b"pack"]), "shared", ctx)
    upload_id = temp_file_id.removeprefix("shared_")
    day, _ = upload_id.split("-", 1)
    day_dir = f"viking://buckets/temp/alice/{day[:4]}/{day[4:6]}/{day[6:8]}"

    async with store.hold_pack_uploads([temp_file_id], ctx) as leases:
        assert [uri for uri, _ in leases] == [day_dir]
        lease = leases[0][1]
        await store.record_pack_task(day_dir, "task-1", ctx, lease_ref=lease)
        assert await vfs.exists(f"{day_dir}/.ovpack-tasks/task-1", ctx=ctx)


@pytest.mark.asyncio
async def test_cleanup_full_restore_uploads_after_success(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
):
    vfs = local_viking_fs(tmp_path / "agfs")
    monkeypatch.setattr(temp_upload_store, "get_viking_fs", lambda: vfs)
    store = temp_upload_store.TempUploadStore(ServerConfig())
    ctx = RequestContext(user=UserIdentifier("account-a", "root"), role=Role.ROOT)

    temp_file_id = await store.save_full_restore_upload(_UploadFile([b"restore"]), ctx)
    upload_id = temp_file_id.removeprefix("full_restore_")
    directory = f"viking://upload/.full-restore/{upload_id}"
    assert await vfs.exists(f"{directory}/content", ctx=ctx)

    await store.cleanup_full_restore_uploads([temp_file_id], ctx)
    assert not await vfs.exists(directory, ctx=ctx)


@pytest.mark.asyncio
async def test_temp_cleanup_deletes_whole_expired_day(monkeypatch: pytest.MonkeyPatch, tmp_path: Path):
    vfs = local_viking_fs(tmp_path / "agfs")
    monkeypatch.setattr(temp_upload_store, "get_viking_fs", lambda: vfs)
    ctx = _ctx()
    old = "viking://buckets/temp/alice/2026/12/20/up-old"
    live = "viking://buckets/temp/alice/2026/12/21/up-live"
    await vfs.write_file(f"{old}/content", "old", ctx=ctx)
    await vfs.write_file(f"{live}/content", "live", ctx=ctx)
    cutoff_ms = int(datetime(2026, 12, 21, 12, tzinfo=timezone.utc).timestamp() * 1000)
    stats = ScopeStats()

    await TempBucketCleanup(vfs).clean(ctx, cutoff_ms, stats)

    assert stats.deleted == 1
    assert not await vfs.exists(old, ctx=ctx)
    assert await vfs.exists(live, ctx=ctx)


@pytest.mark.asyncio
@pytest.mark.parametrize("scope", ["events", "temp"])
async def test_cleanup_prunes_only_empty_years_and_months(
    scope: str, monkeypatch: pytest.MonkeyPatch, watch_vfs, watch_tracker
):
    vfs = watch_vfs
    ctx = _ctx()
    if scope == "events":
        root = "viking://user/alice/memories/events"
        cleanup = CalendarCleanup(FSService(viking_fs=vfs), vfs, page_size=1)
    else:
        root = "viking://buckets/temp/alice"
        cleanup = TempBucketCleanup(vfs)

    old_days = [f"{root}/2026/11/{day:02}" for day in range(1, 11)]
    old_days += [f"{root}/2025/12/01", f"{root}/2026/12/01"]
    keep_files = [f"{root}/2026/12/keep.txt", f"{root}/2026/keep.txt"]
    for uri in [*(f"{day}/entry.txt" for day in old_days), *keep_files]:
        await vfs.write_file(uri, "keep", ctx=ctx)
    await vfs.mkdir(f"{root}/2024/12", ctx=ctx)
    vector_store = SimpleNamespace(delete_uris=AsyncMock(return_value=0))
    monkeypatch.setattr(vfs, "vector_store", vector_store)
    ls = AsyncMock(wraps=vfs.ls)
    monkeypatch.setattr(vfs, "ls", ls)
    stats = ScopeStats()
    cutoff_ms = int(datetime(2026, 12, 2, tzinfo=timezone.utc).timestamp() * 1000)

    await cleanup.clean(ctx, cutoff_ms, stats)

    assert stats.failed == 0, stats.errors
    assert stats.deleted == len(old_days)
    for uri in keep_files:
        assert await vfs.read_file_bytes(uri, ctx=ctx) == b"keep"
    pruned = [f"{root}/{bucket}" for bucket in ("2024/12", "2024", "2025/12", "2025", "2026/11")]
    for uri in [*old_days, *pruned]:
        assert not await vfs.exists(uri, ctx=ctx)
    assert await vfs.exists(root, ctx=ctx)
    if scope == "temp":
        assert sum(call.args[0] == f"{root}/2026/11" for call in ls.await_args_list) == 1
        vector_store.delete_uris.assert_not_awaited()
    else:
        deleted = {
            call.args[1][0]: call.kwargs["recursive"]
            for call in vector_store.delete_uris.await_args_list
        }
        assert deleted == {**dict.fromkeys(old_days, True), **dict.fromkeys(pruned, False)}


@pytest.mark.asyncio
async def test_temp_parent_prune_preserves_locked_new_day(monkeypatch, tmp_path):
    vfs = local_viking_fs(tmp_path / "agfs")
    ctx = _ctx()
    month = "viking://buckets/temp/alice/2026/12"
    old_day, new_day = f"{month}/01", f"{month}/02"
    await vfs.write_file(f"{old_day}/content", "expired", ctx=ctx)
    remove_empty_directory = vfs.remove_empty_directory
    prune_attempted = False

    async def prune_directory(uri, ctx, *, no_vector):
        nonlocal prune_attempted
        if uri != month:
            return await remove_empty_directory(uri, ctx, no_vector=no_vector)
        prune_attempted = True
        await vfs.write_file(f"{new_day}/content", "new", ctx=ctx)
        await vfs.write_file(f"{new_day}/.ovpack-tasks/task-1", "alice", ctx=ctx)
        lease = await vfs.pathlock_tree(new_day, ctx=ctx)
        try:
            await remove_empty_directory(uri, ctx, no_vector=no_vector)
        finally:
            await vfs.async_agfs.pathlock_release(lease)

    monkeypatch.setattr(vfs, "remove_empty_directory", prune_directory)
    stats = ScopeStats()
    cutoff_ms = int(datetime(2026, 12, 2, tzinfo=timezone.utc).timestamp() * 1000)
    await TempBucketCleanup(vfs).clean(ctx, cutoff_ms, stats)

    assert prune_attempted
    assert stats.deleted == 1
    assert stats.failed == 0
    assert await vfs.read_file_bytes(f"{new_day}/content", ctx=ctx) == b"new"
    assert await vfs.read_file_bytes(f"{new_day}/.ovpack-tasks/task-1", ctx=ctx) == b"alice"


@pytest.mark.asyncio
async def test_upload_triggers_cleanup_once_per_day(
    monkeypatch: pytest.MonkeyPatch,
):
    files: dict[str, str] = {}

    class _FakeVfs:
        async def read_file(self, uri, ctx=None):
            return files.get(uri, b"")

        async def write_file(self, uri, content, ctx=None, auto_pathlock=True):
            files[uri] = content

        async def remove_files(self, uri, recursive=False, ctx=None, auto_pathlock=True):
            files.pop(uri, None)

    service = SimpleNamespace(fs=SimpleNamespace(emit_directory_expire=AsyncMock()))
    monkeypatch.setattr(temp_upload_store, "get_viking_fs", lambda: _FakeVfs())
    monkeypatch.setattr(temp_upload_store, "get_service_or_none", lambda: service)
    store = temp_upload_store.TempUploadStore(
        ServerConfig(temp_upload=TempUploadConfig(ttl_seconds=2 * 24 * 3600))
    )
    ctx = _ctx()

    await store._maybe_trigger_temp_cleanup(ctx)
    await store._maybe_trigger_temp_cleanup(ctx)

    service.fs.emit_directory_expire.assert_awaited_once()
    kwargs = service.fs.emit_directory_expire.await_args.kwargs
    assert kwargs["older_than"] == "2d"
    marker = f"viking://buckets/temp/alice/{temp_upload_store._TEMP_TTL_MARKER}"
    assert files[marker] == time.strftime("%Y%m%d", time.gmtime())
