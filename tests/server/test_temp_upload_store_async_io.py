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
from openviking.service.filesystem.directory_expire.scopes import ScopeStats
from openviking.service.filesystem.directory_expire.temp import TempBucketCleanup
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
    monkeypatch.setattr(
        "openviking.server.dependencies.get_service_or_none",
        lambda: service,
    )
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
