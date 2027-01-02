# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
from __future__ import annotations

import asyncio
import time
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import pytest

from openviking.pyagfs import AsyncAGFSClient
from openviking.pyagfs.exceptions import AGFSNotFoundError, GitRestoreWritebackPartialError
from openviking.server.identity import RequestContext, Role
from openviking.service.compile.targets import CompileStateStore
from openviking.storage.read_result import ReadResult
from openviking.storage.viking_fs import VikingFS
from openviking.storage.viking_fs._ops import (
    _invalidate_read_cache,
    _invalidate_read_cache_prefix,
)
from openviking.storage.viking_fs._read_cache import ReadContentCache
from openviking_cli.exceptions import NotFoundError, PermissionDeniedError, ResourceExhaustedError
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config.agfs_config import AGFSConfig


class FakeAsyncAGFS:
    """Small stateful backend covering read, mutation, and snapshot calls."""

    def __init__(self, read_delay_seconds: float = 0.0) -> None:
        self.files: dict[str, bytes] = {}
        self.dirs: set[str] = set()
        self.read_calls = 0
        self.stat_calls = 0
        self.timestamp_version = 1
        self.read_delay_seconds = read_delay_seconds

    async def read(self, path: str, *args, **kwargs) -> bytes:
        self.read_calls += 1
        if self.read_delay_seconds:
            await asyncio.sleep(self.read_delay_seconds)
        if path not in self.files:
            raise AGFSNotFoundError(path)
        return self.files[path]

    async def stat(self, path: str, *args, **kwargs) -> dict[str, Any]:
        self.stat_calls += 1
        if path in self.dirs:
            return {"isDir": True, "size": 0, "timestamp_version": self.timestamp_version}
        if path in self.files:
            return {
                "isDir": False,
                "size": len(self.files[path]),
                "timestamp_version": self.timestamp_version,
            }
        raise AGFSNotFoundError(path)

    async def write(self, path: str, data, *args, **kwargs) -> str:
        self.files[path] = data if isinstance(data, bytes) else data.encode("utf-8")
        self.timestamp_version += 1
        return path

    async def append(self, path: str, data, *, fs_ctx=None, auto_pathlock=True) -> str:
        del fs_ctx, auto_pathlock
        if path not in self.files:
            raise AGFSNotFoundError(path)
        combined = self.files[path] + (data if isinstance(data, bytes) else data.encode("utf-8"))
        await self.write(path, combined)
        return f"Appended {len(data)} bytes"

    async def ensure_parent_dirs(self, path: str, *args, **kwargs) -> None:
        return None

    async def mkdir(self, path: str, *args, **kwargs) -> None:
        self.dirs.add(path)

    async def rm(self, path: str, recursive: bool = False, *args, **kwargs):
        if recursive:
            prefix = path.rstrip("/") + "/"
            for file_path in list(self.files):
                if file_path == path or file_path.startswith(prefix):
                    self.files.pop(file_path, None)
            for dir_path in list(self.dirs):
                if dir_path == path or dir_path.startswith(prefix):
                    self.dirs.discard(dir_path)
        else:
            if path not in self.files and path not in self.dirs:
                raise AGFSNotFoundError(path)
            self.files.pop(path, None)
            self.dirs.discard(path)
        return {}

    async def pathlock_acquire_exact(self, path: str, *args, **kwargs) -> dict:
        return {"lease_ref": f"exact:{path}"}

    async def pathlock_acquire_tree(self, path: str, *args, **kwargs) -> dict:
        return {"lease_ref": f"tree:{path}"}

    async def pathlock_acquire_batch(self, requests, *args, **kwargs) -> dict:
        return {"lease_ref": "batch"}

    async def pathlock_release(self, lease, *args, **kwargs) -> None:
        return None


class SyncMutationAGFS:
    """Synchronous native stub used by the real ``AsyncAGFSClient`` adapter."""

    def __init__(self) -> None:
        self.operations: list[tuple[str, str, str | None]] = []

    def write(self, path: str, data, **kwargs) -> str:
        self.operations.append(("write", path, None))
        return path

    async def write_async(self, path: str, data, max_retries: int = 3, *, ctx=None) -> str:
        del max_retries, ctx
        return self.write(path, data)

    async def append_async(self, path: str, data, *, ctx=None) -> str:
        del ctx
        self.operations.append(("append", path, None))
        return f"Appended {len(data)} bytes"

    def rm(self, path: str, **kwargs) -> dict[str, Any]:
        self.operations.append(("rm", path, None))
        return {}

    async def rm_async(self, path: str, recursive: bool = False, force: bool = True, *, ctx=None):
        del recursive, force, ctx
        return self.rm(path)

    def mv(self, old_path: str, new_path: str, **kwargs) -> dict[str, Any]:
        self.operations.append(("mv", old_path, new_path))
        return {}

    async def mv_async(self, old_path: str, new_path: str, *, ctx=None):
        del ctx
        return self.mv(old_path, new_path)

    async def stat_async(self, path: str, *, ctx=None):
        del ctx
        return {"isDir": "srcdir" in path}

    async def cat_async(self, path: str, *, ctx=None):
        del ctx
        self.operations.append(("cat", path, None))
        return b""

    async def ls_async(self, path: str, ctx=None, **options):
        del path, ctx, options
        return []

    async def mkdir_async(self, path: str, mode: str = "755", *, ctx=None):
        del path, mode, ctx
        return {}

    async def copy_within_mount_async(self, src_path: str, dst_path: str, *, ctx=None):
        del ctx
        self.operations.append(("copy", src_path, dst_path))
        return {"performed": True}

    def ensure_parent_dirs(self, path: str, **kwargs) -> None:
        return None

    async def ensure_parent_dirs_async(self, path: str, mode: str = "755", *, ctx=None) -> dict:
        del mode, ctx
        self.ensure_parent_dirs(path)
        return {"message": "parent directories ensured"}


def _ctx(user_id: str = "default", account_id: str = "default") -> RequestContext:
    return RequestContext(user=UserIdentifier(account_id, user_id), role=Role.ROOT)


def _make_fs(
    *,
    enabled: bool = True,
    max_entries: int = 8,
    max_entry_bytes: int = 256 * 1024,
    read_delay_seconds: float = 0.0,
) -> tuple[VikingFS, FakeAsyncAGFS]:
    fs = VikingFS(
        agfs=object(),
        content_cache_config=SimpleNamespace(
            enabled=enabled,
            ttl_seconds=600,
            max_entries=max_entries,
            max_entry_bytes=max_entry_bytes,
        ),
    )
    fake = FakeAsyncAGFS(read_delay_seconds=read_delay_seconds)
    fs._async_agfs = fake
    return fs, fake


def _make_observed_fs() -> tuple[VikingFS, SyncMutationAGFS]:
    native = SyncMutationAGFS()
    fs = VikingFS(
        agfs=native,
        content_cache_config=SimpleNamespace(
            enabled=True,
            ttl_seconds=600,
            max_entries=8,
            max_entry_bytes=256 * 1024,
        ),
    )
    return fs, native


def _path(fs: VikingFS, uri: str, ctx: RequestContext | None = None) -> str:
    return fs._uri_to_path(uri, ctx=ctx or _ctx())


def _cache_key(fs: VikingFS, ctx: RequestContext, uri: str) -> str:
    return _path(fs, uri, ctx)


def test_content_cache_config_is_opt_in():
    default = AGFSConfig()
    assert default.content_cache.enabled is False
    assert default.content_cache.ttl_seconds == 600
    assert default.content_cache.max_entries == 4096
    assert default.content_cache.max_entry_bytes == 256 * 1024

    enabled = AGFSConfig(
        content_cache={
            "enabled": True,
            "ttl_seconds": 30,
            "max_entries": 4,
            "max_entry_bytes": 1024,
        }
    )
    assert enabled.content_cache.enabled is True
    assert enabled.content_cache.ttl_seconds == 30

    fractional = AGFSConfig(content_cache={"enabled": True, "ttl_seconds": 0.5})
    assert fractional.content_cache.ttl_seconds == 0.5


def test_disabled_cache_invalidation_helpers_skip_path_conversion(monkeypatch):
    fs, _ = _make_fs(enabled=False)
    ctx = _ctx()

    def unexpected_path_conversion(*args, **kwargs):
        raise AssertionError("disabled cache must not convert URI paths")

    monkeypatch.setattr(fs, "_uri_to_path", unexpected_path_conversion)

    assert _invalidate_read_cache(fs, "viking://resources/a.txt", ctx) == 0
    assert _invalidate_read_cache_prefix(fs, "viking://resources", ctx) == 0


def test_disabled_cache_does_not_retain_mutation_versions():
    cache = ReadContentCache(enabled=False)

    for index in range(100):
        path = f"/local/default/resources/{index}.txt"
        cache.observe_mutation("write", (path,))
        cache.observe_mutation("rm_tree", (path,))

    assert cache._ver == {}
    assert cache._active_reads == {}


@pytest.mark.asyncio
async def test_default_cache_is_disabled(monkeypatch):
    fs, fake = _make_fs(enabled=False)
    uri = "viking://resources/notes.txt"
    fake.files[_path(fs, uri)] = b"body"
    monkeypatch.setattr(fs, "_ensure_access", AsyncMock())

    assert await fs.read_file(uri, ctx=_ctx()) == "body"
    assert await fs.read_file(uri, ctx=_ctx()) == "body"
    assert fake.read_calls == 2
    assert fake.stat_calls == 0
    assert len(fs._read_cache) == 0


@pytest.mark.asyncio
async def test_explicit_cache_hits_after_authorization(monkeypatch):
    fs, fake = _make_fs()
    uri = "viking://resources/notes.txt"
    fake.files[_path(fs, uri)] = b"body"
    ensure_access = AsyncMock()
    monkeypatch.setattr(fs, "_ensure_access", ensure_access)

    assert await fs.read_file(uri, ctx=_ctx()) == "body"
    assert await fs.read_file(uri, ctx=_ctx()) == "body"

    assert fake.read_calls == 1
    assert fs._read_cache.hits == 1
    assert ensure_access.await_count == 2


@pytest.mark.asyncio
async def test_end_to_end_read_cache_saves_repeated_backend_latency(monkeypatch):
    """Public read_file path: measure storage I/O saved by the opt-in cache.

    Each ``FakeAsyncAGFS.read()`` sleeps for a fixed synthetic round-trip so the
    wall-clock comparison models real backend latency instead of local CPU noise.
    Every read still goes through URI resolution, authorization, cache lookup,
    and (on miss) backend fetch via the public ``VikingFS.read_file`` API.
    """
    reads = 10
    backend_delay_s = 0.02
    uri = "viking://resources/hot-guide.md"
    payload = ("OpenViking content cache end-to-end benchmark. " * 100).strip()

    disabled_fs, disabled_backend = _make_fs(enabled=False, read_delay_seconds=backend_delay_s)
    enabled_fs, enabled_backend = _make_fs(enabled=True, read_delay_seconds=backend_delay_s)
    for fs, backend in ((disabled_fs, disabled_backend), (enabled_fs, enabled_backend)):
        backend.files[_path(fs, uri)] = payload.encode("utf-8")
        monkeypatch.setattr(fs, "_ensure_access", AsyncMock())

    ctx = _ctx()
    start = time.perf_counter()
    for _ in range(reads):
        assert await disabled_fs.read_file(uri, ctx=ctx) == payload
    disabled_elapsed = time.perf_counter() - start

    start = time.perf_counter()
    for _ in range(reads):
        assert await enabled_fs.read_file(uri, ctx=ctx) == payload
    enabled_elapsed = time.perf_counter() - start

    saved_elapsed = disabled_elapsed - enabled_elapsed
    reduction = saved_elapsed / disabled_elapsed if disabled_elapsed else 0.0
    speedup = disabled_elapsed / enabled_elapsed if enabled_elapsed else float("inf")
    print(
        "\n[perf] content_cache end-to-end read_file: "
        f"reads={reads}, configured_backend_sleep={backend_delay_s * 1000:.0f} ms/read, "
        f"cache_off={disabled_elapsed * 1000:.1f} ms "
        f"({disabled_backend.read_calls} backend reads, "
        f"{disabled_elapsed * 1000 / reads:.1f} ms/read), "
        f"cache_on={enabled_elapsed * 1000:.1f} ms "
        f"({enabled_backend.read_calls} backend read, "
        f"{enabled_fs._read_cache.hits} cache hits, "
        f"{enabled_elapsed * 1000 / reads:.1f} ms/read), "
        f"saved={saved_elapsed * 1000:.1f} ms ({reduction:.1%}), "
        f"speedup={speedup:.2f}x"
    )

    assert disabled_backend.read_calls == reads
    assert enabled_backend.read_calls == 1
    assert enabled_fs._read_cache.hits == reads - 1
    assert disabled_backend.stat_calls == 0
    assert enabled_backend.stat_calls == 0
    assert enabled_elapsed < disabled_elapsed * 0.5


@pytest.mark.asyncio
async def test_cache_hit_does_not_track_inflight_read(monkeypatch):
    fs, fake = _make_fs()
    uri = "viking://resources/notes.txt"
    ctx = _ctx()
    key = _cache_key(fs, ctx, uri)
    fs._read_cache.put(key, "cached-body")
    monkeypatch.setattr(fs, "_ensure_access", AsyncMock())

    calls: list[str] = []
    original_begin_read = fs._read_cache.begin_read
    original_finish_read = fs._read_cache.finish_read

    def begin_read(path: str):
        calls.append("begin")
        return original_begin_read(path)

    def finish_read(path: str):
        calls.append("finish")
        original_finish_read(path)

    monkeypatch.setattr(fs._read_cache, "begin_read", begin_read)
    monkeypatch.setattr(fs._read_cache, "finish_read", finish_read)

    assert await fs.read_file(uri, ctx=ctx) == "cached-body"
    assert calls == []
    assert fs._read_cache._active_reads == {}
    assert fake.read_calls == 0


@pytest.mark.asyncio
async def test_cache_miss_tracks_read_before_backend_fetch(monkeypatch):
    fs, fake = _make_fs()
    uri = "viking://resources/notes.txt"
    ctx = _ctx()
    key = _cache_key(fs, ctx, uri)
    monkeypatch.setattr(fs, "_ensure_access", AsyncMock())

    calls: list[str] = []
    original_begin_read = fs._read_cache.begin_read
    original_put = fs._read_cache.put
    original_finish_read = fs._read_cache.finish_read

    def begin_read(path: str):
        calls.append("begin")
        return original_begin_read(path)

    def put(path: str, text: str, version=None, *, size_bytes=None):
        calls.append("put")
        return original_put(path, text, version, size_bytes=size_bytes)

    def finish_read(path: str):
        calls.append("finish")
        original_finish_read(path)

    async def read(path: str, *args, **kwargs) -> bytes:
        calls.append("read")
        assert fs._read_cache._active_reads[key] == 1
        return b"fresh-body"

    monkeypatch.setattr(fs._read_cache, "begin_read", begin_read)
    monkeypatch.setattr(fs._read_cache, "put", put)
    monkeypatch.setattr(fs._read_cache, "finish_read", finish_read)
    monkeypatch.setattr(fake, "read", read)

    assert await fs.read_file(uri, ctx=ctx) == "fresh-body"
    assert calls == ["begin", "read", "put", "finish"]
    assert fs._read_cache._active_reads == {}


@pytest.mark.asyncio
async def test_cache_key_is_shared_across_users_in_one_account(monkeypatch):
    fs, fake = _make_fs()
    uri = "viking://resources/shared.txt"
    fake.files[_path(fs, uri)] = b"shared-body"
    monkeypatch.setattr(fs, "_ensure_access", AsyncMock())

    assert await fs.read_file(uri, ctx=_ctx("alice")) == "shared-body"
    assert await fs.read_file(uri, ctx=_ctx("bob")) == "shared-body"

    assert fake.read_calls == 1
    assert fs._read_cache.hits == 1


@pytest.mark.asyncio
async def test_timeout_does_not_trigger_extra_stat(monkeypatch):
    fs, fake = _make_fs()
    uri = "viking://resources/unavailable.txt"
    monkeypatch.setattr(fs, "_ensure_access", AsyncMock())

    async def timeout_read(*args, **kwargs):
        fake.read_calls += 1
        raise TimeoutError("backend timeout")

    monkeypatch.setattr(fake, "read", timeout_read)

    with pytest.raises(TimeoutError, match="backend timeout"):
        await fs.read_file(uri, ctx=_ctx())

    assert fake.read_calls == 1
    assert fake.stat_calls == 0


@pytest.mark.asyncio
async def test_acl_denial_never_returns_cached_body(monkeypatch):
    fs, fake = _make_fs()
    uri = "viking://resources/secret.txt"
    ctx = _ctx("alice")
    fake.files[_path(fs, uri, ctx)] = b"secret"
    ensure_access = AsyncMock()
    monkeypatch.setattr(fs, "_ensure_access", ensure_access)

    assert await fs.read_file(uri, ctx=ctx) == "secret"
    ensure_access.side_effect = PermissionDeniedError("denied", resource=uri)

    with pytest.raises(PermissionDeniedError):
        await fs.read_file(uri, ctx=ctx)
    assert fake.read_calls == 1


@pytest.mark.asyncio
async def test_each_vikingfs_instance_has_an_isolated_cache(monkeypatch):
    fs_a, fake = _make_fs()
    fs_b = VikingFS(
        agfs=object(),
        content_cache_config=SimpleNamespace(
            enabled=True,
            ttl_seconds=600,
            max_entries=8,
            max_entry_bytes=256 * 1024,
        ),
    )
    fs_b._async_agfs = fake
    uri = "viking://resources/shared.txt"
    fake.files[_path(fs_a, uri)] = b"first"
    monkeypatch.setattr(fs_a, "_ensure_access", AsyncMock())
    monkeypatch.setattr(fs_b, "_ensure_access", AsyncMock())

    assert await fs_a.read_file(uri, ctx=_ctx()) == "first"
    fake.files[_path(fs_a, uri)] = b"second"

    assert await fs_b.read_file(uri, ctx=_ctx()) == "second"
    assert await fs_a.read_file(uri, ctx=_ctx()) == "first"
    assert fake.read_calls == 2
    assert fake.stat_calls == 0


@pytest.mark.asyncio
async def test_with_meta_bypasses_body_cache(monkeypatch):
    fs, fake = _make_fs()
    uri = "viking://resources/meta.txt"
    fake.files[_path(fs, uri)] = b"old"
    monkeypatch.setattr(fs, "_ensure_access", AsyncMock())

    assert await fs.read_file(uri, ctx=_ctx()) == "old"
    fake.files[_path(fs, uri)] = b"new"
    fake.timestamp_version += 1

    result = await fs.read_file(uri, ctx=_ctx(), with_meta=True)

    assert isinstance(result, ReadResult)
    assert result.content == "new"
    assert result.meta["timestamp_version"] == fake.timestamp_version
    assert fake.read_calls == 2
    assert fake.stat_calls == 1


@pytest.mark.asyncio
async def test_max_bytes_never_uses_cached_full_body(monkeypatch):
    fs, fake = _make_fs()
    uri = "viking://resources/large.txt"
    fake.files[_path(fs, uri)] = b"abcdef"
    monkeypatch.setattr(fs, "_ensure_access", AsyncMock())

    assert await fs.read_file(uri, ctx=_ctx()) == "abcdef"
    with pytest.raises(ResourceExhaustedError):
        await fs.read_file(uri, ctx=_ctx(), max_bytes=3)
    assert fake.read_calls == 1
    assert fake.stat_calls == 1


def test_cache_size_limit_counts_utf8_bytes():
    cache = ReadContentCache(enabled=True, max_entry_bytes=3)
    readable = "/local/default/resources/a.txt"
    rejected = "/local/default/resources/b.txt"

    cache.put(readable, "abc")
    cache.put(rejected, "汉字")
    cache.put("/local/default/resources/empty", "")

    assert cache.get(readable) == "abc"
    assert cache.get(rejected) is None
    assert len(cache) == 1


def test_prefix_invalidation_has_a_path_boundary():
    cache = ReadContentCache(enabled=True)
    exact = "/local/default/resources/a"
    child = "/local/default/resources/a/file.txt"
    sibling = "/local/default/resources/abc"
    cache.put(exact, "exact")
    cache.put(child, "child")
    cache.put(sibling, "sibling")

    cache.invalidate_prefix("/local/default/resources/a")

    assert cache.get(exact) is None
    assert cache.get(child) is None
    assert cache.get(sibling) == "sibling"


def test_late_refill_after_write_is_rejected_without_evicting_siblings():
    cache = ReadContentCache(enabled=True)
    key = "/local/default/resources/race.txt"
    sibling = "/local/default/resources/sibling.txt"
    cache.put(sibling, "fresh-sibling")
    observed = cache.begin_read(key)

    cache.invalidate(key)
    cache.put(key, "stale-body", observed)
    cache.finish_read(key)

    assert cache.get(key) is None
    assert cache.get(sibling) == "fresh-sibling"
    assert cache.version_misses == 1


def test_unrelated_prefix_invalidation_keeps_inflight_read_publishable():
    cache = ReadContentCache(enabled=True)
    key = "/local/default/resources/keep.txt"
    epoch = cache._epoch
    observed = cache.begin_read(key)

    cache.invalidate_prefix("/local/default/resources/other")
    cache.put(key, "fresh-body", observed)
    cache.finish_read(key)

    assert cache.get(key) == "fresh-body"
    assert cache._epoch == epoch
    assert cache.version_misses == 0


@pytest.mark.asyncio
async def test_all_text_write_paths_invalidate_cache(monkeypatch):
    fs, fake = _make_fs()
    uri = "viking://resources/notes.txt"
    fake.files[_path(fs, uri)] = b"start"
    monkeypatch.setattr(fs, "_ensure_access", AsyncMock())
    monkeypatch.setattr(fs, "_ensure_parent_dirs", AsyncMock())

    assert await fs.read_file(uri, ctx=_ctx()) == "start"
    await fs.write_file(uri, "one", ctx=_ctx())
    assert await fs.read_file(uri, ctx=_ctx()) == "one"

    await fs.write_file_bytes(uri, b"two", ctx=_ctx())
    assert await fs.read_file(uri, ctx=_ctx()) == "two"

    await fs.append_file(uri, "!", ctx=_ctx())
    assert await fs.read_file(uri, ctx=_ctx()) == "two!"

    await fs.append_file_bytes(uri, b"?", ctx=_ctx())
    assert await fs.read_file(uri, ctx=_ctx()) == "two!?"

    await fs.write(uri, "four", ctx=_ctx())
    assert await fs.read_file(uri, ctx=_ctx()) == "four"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("method", "expected_error"),
    [
        ("write_file", RuntimeError),
        ("write_file_bytes", RuntimeError),
        ("append_file", IOError),
        ("append_file_bytes", RuntimeError),
        ("write", RuntimeError),
    ],
)
async def test_failed_write_attempt_invalidates_cached_body(
    monkeypatch, method: str, expected_error: type[Exception]
):
    fs, fake = _make_fs()
    ctx = _ctx()
    uri = "viking://resources/partial.txt"
    path = _path(fs, uri)
    fake.files[path] = b"cached"
    monkeypatch.setattr(fs, "_ensure_access", AsyncMock())
    monkeypatch.setattr(fs, "_ensure_parent_dirs", AsyncMock())

    assert await fs.read_file(uri, ctx=ctx) == "cached"

    async def partial_write(write_path: str, data, *args, **kwargs) -> str:
        fake.files[write_path] = data if isinstance(data, bytes) else data.encode("utf-8")
        raise RuntimeError("backend failed after mutation")

    monkeypatch.setattr(fake, "write", partial_write)

    with pytest.raises(expected_error):
        if method == "write_file":
            await fs.write_file(uri, "partial", ctx=ctx)
        elif method == "write_file_bytes":
            await fs.write_file_bytes(uri, b"partial", ctx=ctx)
        elif method == "append_file":
            await fs.append_file(uri, "partial", ctx=ctx)
        elif method == "append_file_bytes":
            await fs.append_file_bytes(uri, b"partial", ctx=ctx)
        else:
            await fs.write(uri, "partial", ctx=ctx)

    assert fake.files[path].endswith(b"partial")
    assert fs._read_cache.get(_cache_key(fs, ctx, uri)) is None


@pytest.mark.asyncio
async def test_unrelated_rm_does_not_evict_cached_body(monkeypatch):
    fs, fake = _make_fs()
    keep = "viking://resources/keep.txt"
    other = "viking://resources/other.txt"
    fake.files[_path(fs, keep)] = b"keep-body"
    fake.files[_path(fs, other)] = b"other-body"
    monkeypatch.setattr(fs, "_ensure_access", AsyncMock())
    monkeypatch.setattr(fs, "_ensure_file_changes_allowed", AsyncMock())

    assert await fs.read_file(keep, ctx=_ctx()) == "keep-body"
    assert fake.read_calls == 1

    await fs.rm(other, ctx=_ctx(), no_vector=True)

    assert await fs.read_file(keep, ctx=_ctx()) == "keep-body"
    assert fake.read_calls == 1


@pytest.mark.asyncio
async def test_equivalent_uri_write_invalidates_canonical_cache_key(monkeypatch):
    fs, fake = _make_fs()
    canonical = "viking://resources/doc.md"
    equivalent = "viking://resources//doc.md"
    fake.files[_path(fs, canonical)] = b"v1"
    monkeypatch.setattr(fs, "_ensure_access", AsyncMock())

    assert await fs.read_file(canonical, ctx=_ctx()) == "v1"
    await fs.write(equivalent, "v2", ctx=_ctx())

    assert await fs.read_file(canonical, ctx=_ctx()) == "v2"
    assert fake.read_calls == 2


@pytest.mark.asyncio
async def test_rm_invalidates_file_cache(monkeypatch):
    fs, fake = _make_fs()
    uri = "viking://resources/gone.txt"
    fake.files[_path(fs, uri)] = b"gone"
    monkeypatch.setattr(fs, "_ensure_access", AsyncMock())
    monkeypatch.setattr(fs, "_ensure_file_changes_allowed", AsyncMock())

    assert await fs.read_file(uri, ctx=_ctx()) == "gone"
    prefix_calls: list[str] = []
    monkeypatch.setattr(
        fs._read_cache,
        "invalidate_prefix",
        lambda path: prefix_calls.append(path) or 0,
    )
    await fs.rm(uri, ctx=_ctx(), no_vector=True)

    with pytest.raises(NotFoundError):
        await fs.read_file(uri, ctx=_ctx())
    assert prefix_calls == []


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
    prefix_calls: list[str] = []
    monkeypatch.setattr(
        fs._read_cache,
        "invalidate_prefix",
        lambda path: prefix_calls.append(path) or 0,
    )
    await fs.cp(src, dst, ctx=_ctx(), maintain_vectors=False)

    assert await fs.read_file(dst, ctx=_ctx()) == "new"
    assert prefix_calls == []


@pytest.mark.asyncio
async def test_move_file_invalidates_source_and_target(monkeypatch):
    fs, fake = _make_fs()
    src = "viking://resources/source.txt"
    dst = "viking://resources/target.txt"
    src_path, dst_path = _path(fs, src), _path(fs, dst)
    fake.files[src_path] = b"moved"
    fake.files[dst_path] = b"old"

    async def _copy_file(from_uri, to_uri, ctx=None):
        fake.files[dst_path] = fake.files[src_path]

    monkeypatch.setattr(fs, "_ensure_access", AsyncMock())
    monkeypatch.setattr(fs, "_copy_file_through_vikingfs", _copy_file)

    assert await fs.read_file(src, ctx=_ctx()) == "moved"
    assert await fs.read_file(dst, ctx=_ctx()) == "old"
    prefix_calls: list[str] = []
    monkeypatch.setattr(
        fs._read_cache,
        "invalidate_prefix",
        lambda path: prefix_calls.append(path) or 0,
    )
    await fs.move_file(src, dst, ctx=_ctx())

    with pytest.raises(NotFoundError):
        await fs.read_file(src, ctx=_ctx())
    assert await fs.read_file(dst, ctx=_ctx()) == "moved"
    assert prefix_calls == []


@pytest.mark.asyncio
async def test_remove_files_nonrecursive_uses_exact_invalidation(monkeypatch):
    fs, fake = _make_fs()
    ctx = _ctx()
    uri = "viking://resources/gone.txt"
    key = _cache_key(fs, ctx, uri)
    fake.files[key] = b"gone"
    monkeypatch.setattr(fs, "_ensure_access", AsyncMock())

    assert await fs.read_file(uri, ctx=ctx) == "gone"
    prefix_calls: list[str] = []
    monkeypatch.setattr(
        fs._read_cache,
        "invalidate_prefix",
        lambda path: prefix_calls.append(path) or 0,
    )

    await fs.remove_files(uri, recursive=False, ctx=ctx)

    assert prefix_calls == []
    assert fs._read_cache.get(key) is None


def _snapshot_fs(run_result: dict[str, Any] | None = None, run_error: Exception | None = None):
    fs, fake = _make_fs()
    fake.run = AsyncMock(return_value=run_result, side_effect=run_error)
    fake.pathlock_acquire_tree = AsyncMock(return_value={"lease_ref": "restore"})
    fake.pathlock_release = AsyncMock()
    return fs, fake


@pytest.mark.asyncio
async def test_project_restore_invalidates_canonical_prefix():
    fs, fake = _snapshot_fs(
        run_result={"result": "applied", "written_paths": [], "deleted_paths": []}
    )
    ctx = _ctx()
    project = "viking://resources/proj/a.txt"
    sibling = "viking://resources/proj-other/b.txt"
    fs._read_cache.put(_cache_key(fs, ctx, project), "old-project")
    fs._read_cache.put(_cache_key(fs, ctx, sibling), "old-sibling")

    await fs.restore(project_dir="viking://resources/proj", source_commit="main", ctx=ctx)

    assert fs._read_cache.get(_cache_key(fs, ctx, project)) is None
    assert fs._read_cache.get(_cache_key(fs, ctx, sibling)) == "old-sibling"


@pytest.mark.asyncio
async def test_full_restore_clears_only_current_account_cached_bodies():
    fs, _ = _snapshot_fs(run_result={"result": "applied", "written_paths": [], "deleted_paths": []})
    ctx = _ctx()
    other_ctx = _ctx(account_id="other")
    own_key = _cache_key(fs, ctx, "viking://resources/a.txt")
    other_key = _cache_key(fs, other_ctx, "viking://resources/b.txt")
    fs._read_cache.put(own_key, "a")
    fs._read_cache.put(other_key, "b")

    await fs.restore(project_dir=None, source_commit="main", ctx=ctx)

    assert fs._read_cache.get(own_key) is None
    assert fs._read_cache.get(other_key) == "b"


@pytest.mark.asyncio
async def test_partial_restore_failure_still_invalidates_cache():
    error = GitRestoreWritebackPartialError(
        "partial",
        {"written_paths": ["resources/proj/a.txt"], "deleted_paths": []},
    )
    fs, _ = _snapshot_fs(run_error=error)
    fs._schedule_restore_reindex_for_paths = AsyncMock(return_value=None)
    ctx = _ctx()
    uri = "viking://resources/proj/a.txt"
    fs._read_cache.put(_cache_key(fs, ctx, uri), "old")

    with pytest.raises(GitRestoreWritebackPartialError):
        await fs.restore(project_dir="viking://resources/proj", source_commit="main", ctx=ctx)

    assert fs._read_cache.get(_cache_key(fs, ctx, uri)) is None


@pytest.mark.asyncio
async def test_restore_dry_run_does_not_invalidate_cache():
    fs, _ = _snapshot_fs(run_result={"result": "dry_run", "written_paths": []})
    ctx = _ctx()
    uri = "viking://resources/proj/a.txt"
    fs._read_cache.put(_cache_key(fs, ctx, uri), "cached")

    await fs.restore(
        project_dir="viking://resources/proj",
        source_commit="main",
        dry_run=True,
        ctx=ctx,
    )

    assert fs._read_cache.get(_cache_key(fs, ctx, uri)) == "cached"


@pytest.mark.asyncio
async def test_async_agfs_observer_covers_write_rm_cp_and_mv():
    calls: list[tuple[str, tuple[str, ...]]] = []
    native = SyncMutationAGFS()
    client = AsyncAGFSClient(native)
    client.add_mutation_observer(lambda operation, paths: calls.append((operation, paths)))

    await client.write("/local/default/a.txt", b"a")
    await client.rm("/local/default/b.txt")
    await client.rm("/local/default/tree", recursive=True)
    await client.cp("/local/default/c.txt", "/local/default/d.txt")
    await client.cp("/local/default/srcdir", "/local/default/dstdir", recursive=True)
    await client.append("/local/default/a.txt", b"b")
    await client.mv("/local/default/e.txt", "/local/default/f.txt")

    assert calls == [
        ("write", ("/local/default/a.txt",)),
        ("rm_file", ("/local/default/b.txt",)),
        ("rm_tree", ("/local/default/tree",)),
        ("cp_file", ("/local/default/d.txt",)),
        ("cp_tree", ("/local/default/dstdir",)),
        ("append", ("/local/default/a.txt",)),
        ("mv", ("/local/default/e.txt", "/local/default/f.txt")),
    ]


@pytest.mark.asyncio
async def test_duplicate_registration_keeps_other_shared_caches_subscribed():
    fs, _ = _make_observed_fs()
    cache = ReadContentCache(enabled=True)
    fs._async_agfs.add_mutation_observer(cache.observe_mutation)
    fs._async_agfs.add_mutation_observer(fs._read_cache.observe_mutation)

    path = "/local/default/user/alice/memories/profile.md"
    fs._read_cache.put(path, "old")
    cache.put(path, "old")
    await fs._async_agfs.write(path, b"new")

    assert fs._read_cache.get(path) is None
    assert cache.get(path) is None


@pytest.mark.asyncio
async def test_compile_state_store_direct_write_invalidates_body_cache():
    fs, _ = _make_observed_fs()
    path = "/local/default/_system/compile/tasks/alice/example/state.json"
    fs._read_cache.put(path, '{"old": true}')
    store = CompileStateStore(fs._async_agfs)

    await store.write_json(path, {"new": True})

    assert fs._read_cache.get(path) is None


@pytest.mark.asyncio
async def test_gitignore_write_and_delete_invalidate_cache():
    fs, _ = _make_fs()
    ctx = _ctx()
    uri = "viking://.ovgitignore"
    key = _cache_key(fs, ctx, uri)

    fs._read_cache.put(key, "*.log\n")
    await fs.set_gitignore("*.tmp\n", ctx=ctx)
    assert fs._read_cache.get(key) is None

    fs._read_cache.put(key, "*.tmp\n")
    await fs.delete_gitignore(ctx=ctx)
    assert fs._read_cache.get(key) is None


@pytest.mark.asyncio
async def test_missing_gitignore_delete_invalidates_stale_cache():
    fs, _ = _make_fs()
    ctx = _ctx()
    uri = "viking://.ovgitignore"
    key = _cache_key(fs, ctx, uri)

    fs._read_cache.put(key, "stale\n")
    await fs.delete_gitignore(ctx=ctx)

    assert fs._read_cache.get(key) is None
