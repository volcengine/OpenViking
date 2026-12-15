from __future__ import annotations

import importlib
import sys
import types
from datetime import datetime
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock

import pytest
from fastapi.encoders import jsonable_encoder
from fastapi.responses import Response as FastAPIResponse

from openviking.pyagfs.exceptions import AGFSNotFoundError
from openviking.server.identity import RequestContext, Role
from openviking.server.models import ReadMeta, ReadResponse
from openviking.storage.read_result import ReadResult
from openviking.storage.viking_fs import VikingFS
from openviking.storage.viking_fs import _read_cache as read_cache_module
from openviking.storage.viking_fs._read_cache import CACHE as READ_CACHE
from openviking_cli.exceptions import (
    InvalidArgumentError,
    NotFoundError,
    PermissionDeniedError,
    ResourceExhaustedError,
)
from openviking_cli.session.user_id import UserIdentifier

# Import the content router without executing ``openviking.server.routers``'
# package initializer, which pulls in optional parser native extensions.
_routers_package = types.ModuleType("openviking.server.routers")
_routers_package.__path__ = [
    str(Path(__file__).resolve().parents[2] / "openviking" / "server" / "routers")
]
sys.modules.setdefault("openviking.server.routers", _routers_package)
content_router = importlib.import_module("openviking.server.routers.content")


class FakeAsyncAGFS:
    """Small stateful backend covering the read and mutation paths under test."""

    def __init__(self) -> None:
        self.files: dict[str, bytes] = {}
        self.dirs: set[str] = set()
        self.read_calls = 0
        self.stat_calls = 0
        self.write_calls = 0
        self.timestamp_version = 1

    async def read(self, path: str, *args, **kwargs) -> bytes:
        self.read_calls += 1
        return self.files.get(path, b"")

    async def cat(self, path: str, *args, **kwargs) -> bytes:
        return await self.read(path, *args, **kwargs)

    async def stat(self, path: str, *args, **kwargs) -> dict[str, Any]:
        self.stat_calls += 1
        if path in self.dirs:
            return {
                "isDir": True,
                "size": 0,
                "timestamp_version": self.timestamp_version,
            }
        if path in self.files:
            return {
                "isDir": False,
                "size": len(self.files[path]),
                "timestamp_version": self.timestamp_version,
            }
        raise AGFSNotFoundError(path)

    async def write(self, path: str, data, *args, **kwargs) -> str:
        self.write_calls += 1
        self.files[path] = data if isinstance(data, bytes) else data.encode("utf-8")
        self.timestamp_version += 1
        return path

    async def ensure_parent_dirs(self, path: str, *args, **kwargs) -> None:
        return None

    async def mkdir(self, path: str, *args, **kwargs) -> None:
        self.dirs.add(path)

    async def pathlock_acquire_exact(self, path: str, *args, **kwargs) -> dict:
        return {"lease_ref": f"exact:{path}"}

    async def pathlock_acquire_tree(self, path: str, *args, **kwargs) -> dict:
        return {"lease_ref": f"tree:{path}"}

    async def pathlock_acquire_batch(self, requests, *args, **kwargs) -> dict:
        return {"lease_ref": "batch"}

    async def pathlock_release(self, lease, *args, **kwargs) -> None:
        return None

    async def rm(self, path: str, recursive: bool = False, *args, **kwargs):
        if recursive:
            for file_path in list(self.files):
                if file_path == path or file_path.startswith(path.rstrip("/") + "/"):
                    self.files.pop(file_path, None)
            for dir_path in list(self.dirs):
                if dir_path == path or dir_path.startswith(path.rstrip("/") + "/"):
                    self.dirs.discard(dir_path)
        else:
            self.files.pop(path, None)
            self.dirs.discard(path)
        return {}

    async def cp(self, src: str, dst: str, recursive: bool = False, *args, **kwargs):
        if src in self.files:
            self.files[dst] = self.files[src]
            return {}
        if recursive and src in self.dirs:
            self.dirs.add(dst)
            for file_path, content in list(self.files.items()):
                if file_path.startswith(src.rstrip("/") + "/"):
                    suffix = file_path[len(src.rstrip("/")) :]
                    self.files[dst.rstrip("/") + suffix] = content
            for dir_path in list(self.dirs):
                if dir_path.startswith(src.rstrip("/") + "/"):
                    suffix = dir_path[len(src.rstrip("/")) :]
                    self.dirs.add(dst.rstrip("/") + suffix)
            return {}
        raise AGFSNotFoundError(src)


def _ctx(user_id: str = "default", account_id: str = "default") -> RequestContext:
    return RequestContext(user=UserIdentifier(account_id, user_id), role=Role.ROOT)


def _make_fs() -> tuple[VikingFS, FakeAsyncAGFS]:
    fs = VikingFS(agfs=object())
    fake = FakeAsyncAGFS()
    fs._async_agfs = fake
    return fs, fake


def _path(fs: VikingFS, uri: str, ctx: RequestContext | None = None) -> str:
    return fs._uri_to_path(uri, ctx=ctx or _ctx())


@pytest.fixture(autouse=True)
def _reset_read_cache(monkeypatch):
    monkeypatch.delenv("OPENVIKING_CONTENT_CACHE", raising=False)
    READ_CACHE.clear()
    READ_CACHE.reset_stats()
    yield
    READ_CACHE.clear()
    READ_CACHE.reset_stats()


@pytest.mark.asyncio
async def test_second_read_hits_cache(monkeypatch):
    fs, fake = _make_fs()
    uri = "viking://resources/notes.txt"
    fake.files[_path(fs, uri)] = b"hello\nworld\n"
    monkeypatch.setattr(fs, "_ensure_access", AsyncMock())

    assert await fs.read_file(uri, ctx=_ctx()) == "hello\nworld\n"
    assert await fs.read_file(uri, ctx=_ctx()) == "hello\nworld\n"

    assert fake.read_calls == 1
    assert READ_CACHE.hits == 1


@pytest.mark.asyncio
async def test_cache_hit_still_runs_authorization(monkeypatch):
    fs, fake = _make_fs()
    uri = "viking://resources/notes.txt"
    fake.files[_path(fs, uri)] = b"cached"
    ensure_access = AsyncMock()
    monkeypatch.setattr(fs, "_ensure_access", ensure_access)

    await fs.read_file(uri, ctx=_ctx())
    await fs.read_file(uri, ctx=_ctx())

    assert ensure_access.await_count == 2
    assert fake.read_calls == 1


@pytest.mark.asyncio
async def test_acl_denial_cannot_return_cached_body(monkeypatch):
    fs, fake = _make_fs()
    uri = "viking://resources/secret.txt"
    fake.files[_path(fs, uri)] = b"secret"
    ensure_access = AsyncMock()
    monkeypatch.setattr(fs, "_ensure_access", ensure_access)

    assert await fs.read_file(uri, ctx=_ctx("alice")) == "secret"
    ensure_access.side_effect = PermissionDeniedError("denied", resource=uri)

    with pytest.raises(PermissionDeniedError):
        await fs.read_file(uri, ctx=_ctx("alice"))
    assert fake.read_calls == 1


@pytest.mark.asyncio
async def test_cache_is_isolated_by_user_and_account(monkeypatch):
    fs, fake = _make_fs()
    uri = "viking://resources/notes.txt"
    ctx_a = _ctx("alice", "acct-a")
    ctx_b = _ctx("bob", "acct-a")
    ctx_c = _ctx("alice", "acct-b")
    fake.files[_path(fs, uri, ctx_a)] = b"shared"
    fake.files[_path(fs, uri, ctx_c)] = b"shared"
    monkeypatch.setattr(fs, "_ensure_access", AsyncMock())

    assert await fs.read_file(uri, ctx=ctx_a) == "shared"
    assert await fs.read_file(uri, ctx=ctx_b) == "shared"
    assert await fs.read_file(uri, ctx=ctx_c) == "shared"
    assert await fs.read_file(uri, ctx=ctx_a) == "shared"

    assert fake.read_calls == 3


@pytest.mark.asyncio
async def test_offset_limit_uses_full_cached_body(monkeypatch):
    fs, fake = _make_fs()
    uri = "viking://resources/notes.txt"
    fake.files[_path(fs, uri)] = b"a\nb\nc\nd\n"
    monkeypatch.setattr(fs, "_ensure_access", AsyncMock())

    await fs.read_file(uri, ctx=_ctx())
    hit = await fs.read_file(uri, ctx=_ctx(), offset=1, limit=2)
    READ_CACHE.clear()
    miss = await fs.read_file(uri, ctx=_ctx(), offset=1, limit=2)

    assert hit == miss == "b\nc\n"
    assert fake.read_calls == 2


@pytest.mark.asyncio
async def test_empty_text_is_not_cached(monkeypatch):
    fs, fake = _make_fs()
    uri = "viking://resources/empty.txt"
    fake.files[_path(fs, uri)] = b""
    monkeypatch.setattr(fs, "_ensure_access", AsyncMock())

    assert await fs.read_file(uri, ctx=_ctx()) == ""
    assert await fs.read_file(uri, ctx=_ctx()) == ""
    assert fake.read_calls == 2
    assert len(READ_CACHE) == 0


def test_entry_limit_counts_utf8_bytes(monkeypatch):
    monkeypatch.setattr(read_cache_module, "_MAX_ENTRY_BYTES", 3)
    readable_key = ("default", "default", "viking://resources/a.txt")
    rejected_key = ("default", "default", "viking://resources/b.txt")

    READ_CACHE.put(readable_key, "abc")
    READ_CACHE.put(rejected_key, "æ±‰å­—")

    assert READ_CACHE.get(readable_key) == "abc"
    assert READ_CACHE.get(rejected_key) is None


def test_prefix_invalidation_has_a_path_boundary():
    exact = ("default", "default", "viking://resources/a")
    child = ("default", "default", "viking://resources/a/file.txt")
    sibling = ("default", "default", "viking://resources/abc")
    READ_CACHE.put(exact, "exact")
    READ_CACHE.put(child, "child")
    READ_CACHE.put(sibling, "sibling")

    READ_CACHE.invalidate_prefix("viking://resources/a")

    assert READ_CACHE.get(exact) is None
    assert READ_CACHE.get(child) is None
    assert READ_CACHE.get(sibling) == "sibling"


def test_late_refill_after_write_is_rejected():
    uri = "viking://resources/race.txt"
    key = ("default", "default", uri)
    observed = READ_CACHE.version(uri)

    READ_CACHE.invalidate(uri)
    READ_CACHE.put(key, "stale-body", observed)

    assert READ_CACHE.get(key, READ_CACHE.version(uri)) is None
    assert READ_CACHE.version_misses == 1


@pytest.mark.asyncio
async def test_write_and_write_bytes_invalidate_cache(monkeypatch):
    fs, fake = _make_fs()
    uri = "viking://resources/notes.txt"
    fake.files[_path(fs, uri)] = b"before"
    monkeypatch.setattr(fs, "_ensure_access", AsyncMock())

    assert await fs.read_file(uri, ctx=_ctx()) == "before"
    await fs.write_file(uri, "text", ctx=_ctx())
    assert await fs.read_file(uri, ctx=_ctx()) == "text"

    await fs.write_file_bytes(uri, b"bytes", ctx=_ctx())
    assert await fs.read_file(uri, ctx=_ctx()) == "bytes"


@pytest.mark.asyncio
async def test_direct_write_invalidates_cache(monkeypatch):
    fs, fake = _make_fs()
    uri = "viking://resources/direct.txt"
    fake.files[_path(fs, uri)] = b"old"
    monkeypatch.setattr(fs, "_ensure_access", AsyncMock())

    assert await fs.read_file(uri, ctx=_ctx()) == "old"
    await fs.write(uri, "new", ctx=_ctx())
    assert await fs.read_file(uri, ctx=_ctx()) == "new"


@pytest.mark.asyncio
async def test_append_file_invalidates_cache(monkeypatch):
    fs, fake = _make_fs()
    uri = "viking://resources/notes.txt"
    fake.files[_path(fs, uri)] = b"hello"
    monkeypatch.setattr(fs, "_ensure_access", AsyncMock())

    assert await fs.read_file(uri, ctx=_ctx()) == "hello"
    await fs.append_file(uri, " world", ctx=_ctx())
    assert await fs.read_file(uri, ctx=_ctx()) == "hello world"


@pytest.mark.asyncio
async def test_rm_invalidates_file_cache(monkeypatch):
    fs, fake = _make_fs()
    uri = "viking://resources/gone.txt"
    fake.files[_path(fs, uri)] = b"gone"
    monkeypatch.setattr(fs, "_ensure_access", AsyncMock())

    assert await fs.read_file(uri, ctx=_ctx()) == "gone"
    await fs.rm(uri, ctx=_ctx(), no_vector=True)

    with pytest.raises(NotFoundError):
        await fs.read_file(uri, ctx=_ctx())


@pytest.mark.asyncio
async def test_remove_files_invalidates_directory_prefix(monkeypatch):
    fs, fake = _make_fs()
    directory = "viking://resources/dir"
    uri = f"{directory}/nested.txt"
    dir_path = _path(fs, directory)
    fake.dirs.add(dir_path)
    fake.files[_path(fs, uri)] = b"cached"
    monkeypatch.setattr(fs, "_ensure_access", AsyncMock())

    assert await fs.read_file(uri, ctx=_ctx()) == "cached"
    await fs.remove_files(directory, recursive=True, ctx=_ctx())

    with pytest.raises(NotFoundError):
        await fs.read_file(uri, ctx=_ctx())


@pytest.mark.asyncio
async def test_cp_invalidates_target_cache(monkeypatch):
    fs, fake = _make_fs()
    src = "viking://resources/source.txt"
    dst = "viking://resources/target.txt"
    src_path, dst_path = _path(fs, src), _path(fs, dst)
    fake.files[src_path] = b"new"
    fake.files[dst_path] = b"old"

    async def _copy_entry(*args, **kwargs):
        fake.files[dst_path] = fake.files[src_path]
        return 1

    monkeypatch.setattr(fs, "_ensure_access", AsyncMock())
    monkeypatch.setattr(fs, "_ensure_copy_source_access", AsyncMock())
    monkeypatch.setattr(fs, "_ensure_destination_access", AsyncMock())
    monkeypatch.setattr(fs, "_ensure_file_changes_allowed", AsyncMock())
    monkeypatch.setattr(fs, "_ensure_transfer_parent_directory", AsyncMock())
    monkeypatch.setattr(fs, "_ensure_transfer_target_type", AsyncMock())
    monkeypatch.setattr(fs, "_prepare_transfer_entries", AsyncMock(return_value=()))
    monkeypatch.setattr(fs, "_copy_agfs_entry", _copy_entry)

    assert await fs.read_file(dst, ctx=_ctx()) == "old"
    await fs.cp(src, dst, ctx=_ctx(), maintain_vectors=False)

    assert await fs.read_file(dst, ctx=_ctx()) == "new"


@pytest.mark.asyncio
async def test_partial_cp_failure_still_invalidates_target_cache(monkeypatch):
    fs, fake = _make_fs()
    src = "viking://resources/source.txt"
    dst = "viking://resources/target.txt"
    src_path, dst_path = _path(fs, src), _path(fs, dst)
    fake.files[src_path] = b"partial-new"
    fake.files[dst_path] = b"old"

    async def _copy_then_fail(*args, **kwargs):
        fake.files[dst_path] = fake.files[src_path]
        raise OSError("partial copy")

    monkeypatch.setattr(fs, "_ensure_access", AsyncMock())
    monkeypatch.setattr(fs, "_ensure_copy_source_access", AsyncMock())
    monkeypatch.setattr(fs, "_ensure_destination_access", AsyncMock())
    monkeypatch.setattr(fs, "_ensure_file_changes_allowed", AsyncMock())
    monkeypatch.setattr(fs, "_ensure_transfer_parent_directory", AsyncMock())
    monkeypatch.setattr(fs, "_ensure_transfer_target_type", AsyncMock())
    monkeypatch.setattr(fs, "_prepare_transfer_entries", AsyncMock(return_value=()))
    monkeypatch.setattr(fs, "_copy_agfs_entry", _copy_then_fail)

    assert await fs.read_file(dst, ctx=_ctx()) == "old"
    with pytest.raises(OSError, match="partial copy"):
        await fs.cp(src, dst, ctx=_ctx(), maintain_vectors=False)

    assert await fs.read_file(dst, ctx=_ctx()) == "partial-new"


@pytest.mark.asyncio
async def test_mv_invalidates_source_and_target(monkeypatch):
    fs, fake = _make_fs()
    src = "viking://resources/a.md"
    dst = "viking://resources/b.md"
    src_path, dst_path = _path(fs, src), _path(fs, dst)
    fake.files[src_path] = b"body"
    fake.files[dst_path] = b"old-target"

    async def _copy(**kwargs):
        fake.files[dst_path] = fake.files[src_path]
        return 1

    monkeypatch.setattr(fs, "_ensure_access", AsyncMock())
    monkeypatch.setattr(fs, "_ensure_transfer_parent_directory", AsyncMock())
    monkeypatch.setattr(fs, "_ensure_transfer_target_type", AsyncMock())
    monkeypatch.setattr(fs, "_ensure_file_changes_allowed", AsyncMock())
    monkeypatch.setattr(fs, "_prepare_transfer_entries", AsyncMock(return_value=()))
    monkeypatch.setattr(fs, "_copy_for_mv", _copy)

    assert await fs.read_file(src, ctx=_ctx()) == "body"
    assert await fs.read_file(dst, ctx=_ctx()) == "old-target"
    await fs.mv(src, dst, ctx=_ctx(), vector_mode="none")

    with pytest.raises(NotFoundError):
        await fs.read_file(src, ctx=_ctx())
    assert await fs.read_file(dst, ctx=_ctx()) == "body"


@pytest.mark.asyncio
async def test_move_file_invalidates_source_and_target(monkeypatch):
    fs, fake = _make_fs()
    src = "viking://resources/move-source.txt"
    dst = "viking://resources/move-target.txt"
    src_path, dst_path = _path(fs, src), _path(fs, dst)
    fake.files[src_path] = b"moved"
    fake.files[dst_path] = b"old"

    async def _copy_file(from_uri, to_uri, ctx=None):
        fake.files[dst_path] = fake.files[src_path]

    monkeypatch.setattr(fs, "_ensure_access", AsyncMock())
    monkeypatch.setattr(fs, "_copy_file_through_vikingfs", _copy_file)

    assert await fs.read_file(src, ctx=_ctx()) == "moved"
    assert await fs.read_file(dst, ctx=_ctx()) == "old"
    await fs.move_file(src, dst, ctx=_ctx())

    with pytest.raises(NotFoundError):
        await fs.read_file(src, ctx=_ctx())
    assert await fs.read_file(dst, ctx=_ctx()) == "moved"


@pytest.mark.asyncio
async def test_persist_and_delete_temp_invalidate_target_and_source(monkeypatch):
    fs, fake = _make_fs()
    temp_dir = "viking://temp/user/tree"
    target_dir = "viking://resources/target"
    temp_file = f"{temp_dir}/file.txt"
    target_file = f"{target_dir}/file.txt"
    temp_dir_path = _path(fs, temp_dir)
    target_dir_path = _path(fs, target_dir)
    fake.dirs.add(temp_dir_path)
    fake.dirs.add(target_dir_path)
    fake.files[_path(fs, temp_file)] = b"persisted"
    fake.files[_path(fs, target_file)] = b"old"

    monkeypatch.setattr(fs, "_ensure_access", AsyncMock())

    assert await fs.read_file(target_file, ctx=_ctx()) == "old"
    await fs.persist_temp_tree(temp_dir, target_dir, ctx=_ctx())
    assert await fs.read_file(target_file, ctx=_ctx()) == "persisted"

    assert await fs.read_file(temp_file, ctx=_ctx()) == "persisted"
    await fs.delete_temp(temp_dir, ctx=_ctx())
    with pytest.raises(NotFoundError):
        await fs.read_file(temp_file, ctx=_ctx())


@pytest.mark.asyncio
async def test_max_bytes_cannot_be_bypassed_by_cache(monkeypatch):
    fs, fake = _make_fs()
    uri = "viking://resources/large.txt"
    fake.files[_path(fs, uri)] = b"abcdef"
    monkeypatch.setattr(fs, "_ensure_access", AsyncMock())

    assert await fs.read_file(uri, ctx=_ctx()) == "abcdef"
    with pytest.raises(ResourceExhaustedError):
        await fs.read_file(uri, ctx=_ctx(), max_bytes=3)
    assert fake.read_calls == 1


@pytest.mark.asyncio
async def test_with_meta_reads_fresh_metadata_but_can_hit_body_cache(monkeypatch):
    fs, fake = _make_fs()
    uri = "viking://resources/meta.txt"
    fake.files[_path(fs, uri)] = b"body"
    monkeypatch.setattr(fs, "_ensure_access", AsyncMock())

    first = await fs.read_file(uri, ctx=_ctx(), with_meta=True)
    assert isinstance(first, ReadResult)
    first_version = first.meta["timestamp_version"]
    fake.timestamp_version += 1
    second = await fs.read_file(uri, ctx=_ctx(), with_meta=True)

    assert isinstance(second, ReadResult)
    assert second.content == "body"
    assert second.meta["timestamp_version"] == first_version + 1
    assert fake.read_calls == 1
    assert fake.stat_calls == 2


@pytest.mark.asyncio
async def test_cache_can_be_disabled_by_env(monkeypatch):
    fs, fake = _make_fs()
    uri = "viking://resources/notes.txt"
    fake.files[_path(fs, uri)] = b"uncached"
    monkeypatch.setattr(fs, "_ensure_access", AsyncMock())
    monkeypatch.setenv("OPENVIKING_CONTENT_CACHE", "0")

    assert await fs.read_file(uri, ctx=_ctx()) == "uncached"
    assert await fs.read_file(uri, ctx=_ctx()) == "uncached"
    assert fake.read_calls == 2
    assert len(READ_CACHE) == 0


@pytest.mark.asyncio
async def test_directory_and_missing_file_contracts(monkeypatch):
    fs, fake = _make_fs()
    directory = "viking://resources/folder"
    missing = "viking://resources/missing.txt"
    fake.dirs.add(_path(fs, directory))
    monkeypatch.setattr(fs, "_ensure_access", AsyncMock())

    with pytest.raises(InvalidArgumentError):
        await fs.read_file(directory, ctx=_ctx())
    with pytest.raises(NotFoundError):
        await fs.read_file(missing, ctx=_ctx())


class _FakeFs:
    def __init__(self, value: Any) -> None:
        self.value = value

    async def _result(self, with_meta: bool):
        if with_meta:
            return ReadResult(self.value, ReadMeta(timestamp_version=7))
        return self.value

    async def read(self, uri, ctx, offset, limit, with_meta=False):
        return await self._result(with_meta)

    async def read_visible(self, uri, ctx, offset, limit, with_meta=False):
        return await self._result(with_meta)


class _FakeMcps:
    async def read_live_context(self, result, ctx):
        return None


class _FakeService:
    def __init__(self, value: Any) -> None:
        self.fs = _FakeFs(value)
        self.mcps = _FakeMcps()


@pytest.mark.asyncio
async def test_fast_json_matches_native_read_response_fields(monkeypatch):
    value = "line one\nline two"
    monkeypatch.setattr(content_router, "get_service", lambda: _FakeService(value))
    uri = "0123456789abcdef0123456789abcdef"
    ctx = _ctx()

    monkeypatch.delenv("OPENVIKING_READ_FAST_JSON", raising=False)
    fast = await content_router.read(
        uri=uri, offset=0, limit=-1, with_meta=True, raw=False, _ctx=ctx
    )
    assert isinstance(fast, FastAPIResponse)
    payload = __import__("json").loads(fast.body)

    monkeypatch.setenv("OPENVIKING_READ_FAST_JSON", "0")
    native = await content_router.read(
        uri=uri, offset=0, limit=-1, with_meta=True, raw=False, _ctx=ctx
    )
    assert isinstance(native, ReadResponse)
    assert set(payload) == set(ReadResponse.model_fields)
    assert payload == native.model_dump()
    assert payload["meta"] == {"timestamp_version": 7}


@pytest.mark.asyncio
async def test_fast_json_falls_back_for_non_string_result(monkeypatch):
    result = {"updated_at": datetime(2023, 5, 8)}
    monkeypatch.setattr(content_router, "get_service", lambda: _FakeService(result))
    monkeypatch.delenv("OPENVIKING_READ_FAST_JSON", raising=False)
    uri = "0123456789abcdef0123456789abcdef"

    response = await content_router.read(
        uri=uri, offset=0, limit=-1, with_meta=False, raw=False, _ctx=_ctx()
    )

    assert isinstance(response, ReadResponse)
    assert response.result == result
    encoded = jsonable_encoder(response)
    assert encoded["result"]["updated_at"] == "2023-05-08T00:00:00"


def test_multi_worker_disables_cache(monkeypatch):
    assert read_cache_module.disable_for_multi_worker(1) is False
    assert read_cache_module.cache_enabled() is True

    assert read_cache_module.disable_for_multi_worker(2) is True
    assert read_cache_module.cache_enabled() is False


def test_explicit_cache_setting_wins_over_multi_worker(monkeypatch):
    monkeypatch.setenv("OPENVIKING_CONTENT_CACHE", "1")

    assert read_cache_module.disable_for_multi_worker(4) is False
    assert read_cache_module.cache_enabled() is True
