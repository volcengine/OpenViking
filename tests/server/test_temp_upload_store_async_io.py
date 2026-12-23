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
from openviking_cli.exceptions import InvalidArgumentError, PermissionDeniedError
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
@pytest.mark.parametrize(
    ("cutoff", "expired_days", "retained_days", "future_month"),
    [
        (
            "2026-11-01T00:00:00+00:00",
            ("2026/10/30", "2026/10/31"),
            ("2026/11/01", "2026/11/02"),
            "2026/12",
        ),
        (
            "2027-01-01T00:00:00+00:00",
            ("2026/12/30", "2026/12/31"),
            ("2027/01/01", "2027/01/02"),
            "2027/02",
        ),
        (
            "2024-03-01T12:00:00+00:00",
            ("2024/02/28", "2024/02/29"),
            ("2024/03/01", "2024/03/02"),
            "2024/04",
        ),
        (
            "2026-12-20T12:00:00+00:00",
            (),
            ("2026/12/20", "2026/12/21"),
            "2027/01",
        ),
    ],
    ids=["month-end", "year-end", "leap-day", "no-expired-days"],
)
async def test_cleanup_only_locks_and_deletes_expired_days(
    scope, cutoff, expired_days, retained_days, future_month, monkeypatch, watch_vfs, watch_tracker
):
    vfs = watch_vfs
    ctx = _ctx()
    if scope == "events":
        root = "viking://user/alice/memories/events"
        cleanup = CalendarCleanup(FSService(viking_fs=vfs), page_size=1)
    else:
        root = "viking://buckets/temp/alice"
        cleanup = TempBucketCleanup(vfs)

    old_days = [f"{root}/{day}" for day in expired_days]
    live_days = [f"{root}/{day}" for day in retained_days]
    keep_files = [f"{root}/{retained_days[0][:7]}/keep.txt", f"{root}/2021/02/29/keep.txt"]
    if expired_days:
        keep_files.append(f"{root}/{expired_days[0][:4]}/keep.txt")
    for uri in [*(f"{day}/entry.txt" for day in old_days + live_days), *keep_files]:
        await vfs.write_file(uri, "keep", ctx=ctx)
    for period in ("2020/03", future_month):
        await vfs.mkdir(f"{root}/{period}", ctx=ctx)

    vector_store = SimpleNamespace(delete_uris=AsyncMock(return_value=0))
    monkeypatch.setattr(vfs, "vector_store", vector_store)
    live_lease = await vfs.pathlock_tree(live_days[0], ctx=ctx)
    lock_batch = AsyncMock(wraps=vfs.async_agfs.pathlock_acquire_batch)
    monkeypatch.setattr(vfs.async_agfs, "pathlock_acquire_batch", lock_batch)
    stats = ScopeStats()
    cutoff_ms = int(datetime.fromisoformat(cutoff).timestamp() * 1000)

    try:
        await cleanup.clean(ctx, cutoff_ms, stats)
    finally:
        await vfs.async_agfs.pathlock_release(live_lease)

    tree_paths = {
        request["path"]
        for call in lock_batch.await_args_list
        for request in call.args[0]
        if request["kind"] == "tree"
    }
    assert tree_paths == {vfs._uri_to_path(day, ctx=ctx) for day in old_days}
    assert stats.failed == 0, stats.errors
    assert stats.deleted == len(old_days)
    assert stats.skipped == len(live_days)
    for uri in [*keep_files, *(f"{day}/entry.txt" for day in live_days)]:
        assert await vfs.read_file_bytes(uri, ctx=ctx) == b"keep"
    for uri in old_days:
        assert not await vfs.exists(uri, ctx=ctx)
    for period in ("2020", "2020/03", future_month, *(day[:7] for day in expired_days)):
        assert await vfs.exists(f"{root}/{period}", ctx=ctx)

    if scope == "temp":
        vector_store.delete_uris.assert_not_awaited()
    else:
        deleted = {
            call.args[1][0]: call.kwargs["recursive"]
            for call in vector_store.delete_uris.await_args_list
        }
        assert deleted == dict.fromkeys(old_days, True)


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


@pytest.fixture
def local_upload_store(monkeypatch, tmp_path):
    config = SimpleNamespace(storage=SimpleNamespace(get_upload_temp_dir=lambda: tmp_path))
    monkeypatch.setattr(temp_upload_store, "get_openviking_config", lambda: config)
    return temp_upload_store.TempUploadStore(
        ServerConfig.model_validate({"temp_upload": {"shared_max_size_bytes": 4}})
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("shared", [False, True])
async def test_oversize_upload_closes_before_unlink(
    monkeypatch, tmp_path, shared, local_upload_store
):
    monkeypatch.setattr(
        temp_upload_store, "_create_temp_file", lambda **kwargs: str(tmp_path / "staged")
    )
    real_open = temp_upload_store._open_binary_for_write
    real_unlink = temp_upload_store.os.unlink
    opened = []

    def track_open(path):
        handle = real_open(path)
        opened.append(handle)
        return handle

    def windows_unlink(path):
        if not opened[0].closed:
            raise PermissionError("File is still open")
        real_unlink(path)

    monkeypatch.setattr(temp_upload_store, "_open_binary_for_write", track_open)
    monkeypatch.setattr(temp_upload_store.os, "unlink", windows_unlink)
    upload = _UploadFile([b"1234", b"5"])
    with pytest.raises(InvalidArgumentError, match="exceeds size limit"):
        if shared:
            await temp_upload_store._stream_upload_to_local_temp(upload, 4)
        else:
            await local_upload_store._save_local(upload, _ctx())

    assert opened[0].closed
    assert not list(tmp_path.iterdir())


@pytest.mark.asyncio
async def test_aborted_local_upload_removes_partial_file(tmp_path, local_upload_store):
    upload = SimpleNamespace(
        filename="upload.md", read=AsyncMock(side_effect=[b"abc", RuntimeError("aborted")])
    )
    with pytest.raises(RuntimeError, match="aborted"):
        await local_upload_store._save_local(upload, _ctx())
    assert not list(tmp_path.iterdir())
