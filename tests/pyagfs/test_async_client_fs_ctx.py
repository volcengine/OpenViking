from __future__ import annotations

import asyncio
from typing import Any

import pytest

from openviking.pyagfs.async_client import AsyncAGFSClient
from openviking.pyagfs.helpers import cp
from openviking.storage.errors import InvalidPathLockRequestError


class _RecordingClient:
    """Record ctx values received by the sync AGFS surface."""

    def __init__(self) -> None:
        self.calls: list[tuple[str, str, dict[str, str] | None]] = []
        self.list_options: dict[str, Any] = {}

    def write(self, path: str, data: bytes, *, ctx: dict[str, str] | None = None) -> str:
        """Record write ctx and return a stable fake backend id."""
        self.calls.append(("write", path, ctx))
        return "written"

    def read(self, path: str, *, ctx: dict[str, str] | None = None, **_: Any) -> bytes:
        """Record read ctx and return a stable fake payload."""
        self.calls.append(("read", path, ctx))
        return b"payload"

    def stat(self, path: str, *, ctx: dict[str, str] | None = None) -> dict[str, Any]:
        self.calls.append(("stat", path, ctx))
        return {"size": 7}

    def ls(
        self,
        path: str,
        *,
        ctx: dict[str, str] | None = None,
        **options: Any,
    ) -> list[dict[str, Any]]:
        """Record listing options and return an empty result."""
        self.calls.append(("ls", path, ctx))
        self.list_options = options
        return []

    async def write_async(self, path, data, max_retries=3, *, ctx=None):
        del max_retries
        return self.write(path, data, ctx=ctx)

    async def read_async(self, path, offset=0, size=-1, stream=False, *, ctx=None):
        return self.read(path, ctx=ctx, offset=offset, size=size, stream=stream)

    async def cat_async(self, path, offset=0, size=-1, stream=False, *, ctx=None):
        return self.read(path, ctx=ctx, offset=offset, size=size, stream=stream)

    async def stat_async(self, path, *, ctx=None):
        return self.stat(path, ctx=ctx)

    async def ls_async(self, path, ctx=None, **options):
        return self.ls(path, ctx=ctx, **options)

    async def rm_async(self, path, recursive=False, force=True, *, ctx=None):
        self.calls.append(("rm", path, ctx))
        return {"message": "deleted"}

    async def mv_async(self, old_path, new_path, *, ctx=None):
        self.calls.append(("mv", old_path, ctx))
        return {"message": "renamed"}

    async def grep_async(self, **kwargs):
        self.calls.append(("grep", kwargs.get("path", ""), kwargs.get("ctx")))
        return {"matches": [], "count": 0}

    async def grep_files_async(self, paths, **kwargs):
        self.calls.append(("grep_files", paths, kwargs.get("ctx")))
        return {"matches": [], "count": 0, "files_scanned": len(paths)}

    async def tree_directory_async(self, path, ctx=None, **options):
        self.calls.append(("tree_directory", path, ctx))
        return []

    async def glob_directory_async(self, path, pattern, ctx=None, **options):
        self.calls.append(("glob_directory", path, ctx))
        return {"entries": [], "next_token": None}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("options", "flags"),
    [
        ({}, {}),
        ({"bypass_cache": True}, {"bypass_cache": "true"}),
        (
            {"refresh": True},
            {"bypass_cache": "true", "refresh": "true"},
        ),
    ],
)
async def test_stat_metadata_options_preserve_caller_context(options, flags) -> None:
    client = _RecordingClient()
    agfs = AsyncAGFSClient(client)
    ctx = {"account_id": "tenant", "lease_ref": "lease"}
    assert await agfs.stat("/local/tenant/data/file", fs_ctx=ctx, **options) == {"size": 7}
    assert ctx == {"account_id": "tenant", "lease_ref": "lease"}
    assert client.calls == [("stat", "/local/tenant/data/file", {**ctx, **flags})]


@pytest.mark.asyncio
async def test_async_client_derives_account_ctx_from_local_agfs_path() -> None:
    client = _RecordingClient()
    agfs = AsyncAGFSClient(client)

    await agfs.write("/local/acct-1/data/file.txt", b"x")
    await agfs.ls(
        "/local/acct-1/data",
        offset=2,
        limit=3,
        sort_by="mtime",
        sort_order="desc",
    )

    assert client.calls == [
        ("write", "/local/acct-1/data/file.txt", {"account_id": "acct-1"}),
        ("ls", "/local/acct-1/data", {"account_id": "acct-1"}),
    ]
    assert client.list_options == {
        "offset": 2,
        "limit": 3,
        "sort_by": "mtime",
        "sort_order": "desc",
    }


@pytest.mark.asyncio
async def test_async_client_uses_system_ctx_for_non_local_agfs_path() -> None:
    client = _RecordingClient()
    agfs = AsyncAGFSClient(client)

    await agfs.read("/queue/semantic/dequeue")

    assert client.calls == [("read", "/queue/semantic/dequeue", {"account_id": "_system"})]


@pytest.mark.asyncio
async def test_async_client_preserves_explicit_fs_ctx() -> None:
    client = _RecordingClient()
    agfs = AsyncAGFSClient(client)

    await agfs.write(
        "/local/path-account/data/file.txt", b"x", fs_ctx={"account_id": "ctx-account"}
    )

    assert client.calls == [
        ("write", "/local/path-account/data/file.txt", {"account_id": "ctx-account"})
    ]


@pytest.mark.asyncio
async def test_async_client_rejects_cross_account_transfer() -> None:
    client = _RecordingClient()
    agfs = AsyncAGFSClient(client)

    source, target = "/local/a/data/file.txt", "/local/b/data/file.txt"
    with pytest.raises(ValueError, match="cross-account"):
        await agfs.mv(source, target)
    with pytest.raises(ValueError, match="cross-account"):
        await agfs._copy_file(source, target, fs_ctx={"account_id": "a", "lease_ref": "lease"})


@pytest.mark.asyncio
async def test_async_client_types_native_invalid_pathlock_handoff() -> None:
    class _InvalidHandoffClient:
        def pathlock_adopt(self, ctx, handoff_ref):
            del ctx, handoff_ref
            raise ValueError(
                "invalid lock request: handoff coverage '/local/default/resources/"
                "信贷风险管理_1.md' does not map to lock path "
                "'/local/default/resources/.exact.ovlock.1.md.deadbeef'"
            )

    agfs = AsyncAGFSClient(_InvalidHandoffClient())

    with pytest.raises(InvalidPathLockRequestError) as exc_info:
        await agfs.pathlock_adopt({"owner_id": "producer"})

    assert "handoff coverage" in str(exc_info.value)
    assert isinstance(exc_info.value.__cause__, ValueError)


def test_cp_rejects_cross_account_raw_copy() -> None:
    class _CpClient:
        """Minimal cp client; methods must not be called after account guard fails."""

        def stat(self, path: str) -> dict[str, Any]:
            """Fail if cp checks storage before validating account boundaries."""
            raise AssertionError(f"unexpected stat call: {path}")

    with pytest.raises(ValueError, match="cross-account"):
        cp(_CpClient(), "/local/a/data/file.txt", "/local/b/data/file.txt")


def test_cp_rejects_cross_encryption_domain_raw_copy() -> None:
    class _CpClient:
        """Minimal cp client; methods must not be called after account guard fails."""

        def stat(self, path: str) -> dict[str, Any]:
            """Fail if cp checks storage before validating account boundaries."""
            raise AssertionError(f"unexpected stat call: {path}")

    with pytest.raises(ValueError, match="cross-account"):
        cp(_CpClient(), "/local/a/data/file.txt", "/mem/data/file.txt")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("options", "supports_fast_copy", "expected_io"),
    [
        pytest.param({}, False, ["read buffer", "write buffer"], id="native-copy"),
        pytest.param(
            {"allow_same_mount_fast_path": True},
            True,
            ["raw copy"],
            id="raw-copy-opt-in",
        ),
        pytest.param(
            {"allow_same_mount_fast_path": True},
            False,
            ["raw copy", "read buffer", "write buffer"],
            id="raw-copy-declined",
        ),
    ],
)
async def test_async_cp_copies_bytes_using_the_supported_io(
    options, supports_fast_copy, expected_io
) -> None:
    source = "/local/acct/data/source.bin"
    target = "/local/acct/data/target.bin"
    fs_ctx = {"account_id": "acct", "lease_ref": "lease"}
    payload = b"firstsecond"
    files = {source: payload}
    operations = []
    metadata_reads = []

    class Client:
        def _fail(self, name):
            raise AssertionError(f"sync {name} must not run for native cp")

        def stat(self, *args, **kwargs):
            self._fail("stat")

        def cat(self, *args, **kwargs):
            self._fail("cat")

        def write(self, *args, **kwargs):
            self._fail("write")

        async def stat_async(self, path, *, ctx=None):
            assert ctx == fs_ctx
            metadata_reads.append(path)
            return {"isDir": path == "/local/acct/data"}

        async def ensure_parent_dirs_async(self, path, mode="755", *, ctx=None):
            assert ctx == fs_ctx
            assert path == target
            return {"message": "parent directories ensured"}

        async def copy_within_mount_async(self, src, dst, *, ctx=None):
            assert ctx == fs_ctx
            operations.append("raw copy")
            if supports_fast_copy:
                files[dst] = files[src]
            return {"performed": supports_fast_copy}

        async def cat_async(self, path, offset=0, size=-1, stream=False, *, ctx=None):
            assert ctx == fs_ctx
            assert not stream
            operations.append("read buffer")
            return files[path]

        async def write_async(self, path, data, max_retries=3, *, ctx=None):
            assert ctx == fs_ctx
            operations.append("write buffer")
            files[path] = data
            return path

    agfs = AsyncAGFSClient(Client())
    await agfs.cp(source, target, fs_ctx=fs_ctx, **options)

    assert files[target] == payload
    assert operations == expected_io

    if not options:
        del files[target]
        operations.clear()
        metadata_reads.clear()
        await agfs._copy_file(source, target, fs_ctx=fs_ctx)
        assert files[target] == payload
        assert operations == ["read buffer", "write buffer"]
        assert not metadata_reads


@pytest.mark.asyncio
async def test_async_cp_directory_prepares_parent_once() -> None:
    source = "/local/acct/src"
    target = "/local/acct/dst"
    sub_source = f"{source}/sub"
    sub_target = f"{target}/sub"
    fs_ctx = {"account_id": "acct"}
    dirs = {source, sub_source}
    files = {f"{source}/a.txt": b"a", f"{sub_source}/b.txt": b"b"}
    children = {
        source: [{"name": "sub", "isDir": True}, {"name": "a.txt", "isDir": False}],
        sub_source: [{"name": "b.txt", "isDir": False}],
    }
    ensure_calls = []
    mkdir_calls = []

    class Client:
        async def stat_async(self, path, *, ctx=None):
            assert ctx == fs_ctx
            return {"isDir": path in dirs}

        async def ensure_parent_dirs_async(self, path, mode="755", *, ctx=None):
            assert ctx == fs_ctx
            ensure_calls.append(path)
            return {"message": "parent directories ensured"}

        async def mkdir_async(self, path, mode="755", *, ctx=None):
            assert ctx == fs_ctx
            mkdir_calls.append(path)
            dirs.add(path)
            return {"message": "created"}

        async def ls_async(self, path, ctx=None, **kwargs):
            assert ctx == fs_ctx
            return children[path]

        async def cat_async(self, path, offset=0, size=-1, stream=False, *, ctx=None):
            assert ctx == fs_ctx
            return files[path]

        async def write_async(self, path, data, max_retries=3, *, ctx=None):
            assert ctx == fs_ctx
            files[path] = data
            return path

    agfs = AsyncAGFSClient(Client())
    await agfs.cp(source, target, recursive=True, fs_ctx=fs_ctx)

    assert ensure_calls == [target]
    assert mkdir_calls == [target, sub_target]
    assert files[target + "/a.txt"] == b"a"
    assert files[sub_target + "/b.txt"] == b"b"


@pytest.mark.asyncio
async def test_data_plane_methods_prefer_native_async_bindings() -> None:
    calls: list[tuple[str, tuple[Any, ...], dict[str, Any]]] = []

    class Client:
        def _fail(self, name):
            raise AssertionError(f"sync {name} must not run when async binding exists")

        def read(self, *args, **kwargs):
            self._fail("read")

        def cat(self, *args, **kwargs):
            self._fail("cat")

        def write(self, *args, **kwargs):
            self._fail("write")

        def stat(self, *args, **kwargs):
            self._fail("stat")

        def mkdir(self, *args, **kwargs):
            self._fail("mkdir")

        def ensure_parent_dirs(self, *args, **kwargs):
            self._fail("ensure_parent_dirs")

        async def read_async(self, path, offset=0, size=-1, stream=False, *, ctx=None):
            calls.append(("read", (path, offset, size, stream), ctx))
            return b"data"

        async def cat_async(self, path, offset=0, size=-1, stream=False, *, ctx=None):
            calls.append(("cat", (path, offset, size, stream), ctx))
            return b"data"

        async def write_async(self, path, data, max_retries=3, *, ctx=None):
            calls.append(("write", (path, data, max_retries), ctx))
            return "written"

        async def stat_async(self, path, *, ctx=None):
            calls.append(("stat", (path,), ctx))
            return {"size": 1}

        async def mkdir_async(self, path, mode="755", *, ctx=None):
            calls.append(("mkdir", (path, mode), ctx))
            return {"message": "created"}

        async def ensure_parent_dirs_async(self, path, mode="755", *, ctx=None):
            calls.append(("ensure_parent_dirs", (path, mode), ctx))
            return {"message": "parent directories ensured"}

    agfs = AsyncAGFSClient(Client())
    path = "/local/acct/data/file.txt"
    assert await agfs.read(path, offset=1, size=2) == b"data"
    assert await agfs.cat(path) == b"data"
    assert await agfs.write(path, b"x", max_retries=0) == "written"
    assert await agfs.stat(
        path, fs_ctx={"account_id": "ctx-acct"}, bypass_cache=True, refresh=True
    ) == {"size": 1}
    assert await agfs.mkdir("/local/acct/data", mode="700") == {"message": "created"}
    assert await agfs.ensure_parent_dirs(path) == {"message": "parent directories ensured"}

    assert calls == [
        ("read", (path, 1, 2, False), {"account_id": "acct"}),
        ("cat", (path, 0, -1, False), {"account_id": "acct"}),
        ("write", (path, b"x", 0), {"account_id": "acct"}),
        (
            "stat",
            (path,),
            {"account_id": "ctx-acct", "bypass_cache": "true", "refresh": "true"},
        ),
        ("mkdir", ("/local/acct/data", "700"), {"account_id": "acct"}),
        ("ensure_parent_dirs", (path, "755"), {"account_id": "acct"}),
    ]


@pytest.mark.asyncio
async def test_listing_and_search_methods_prefer_native_async_bindings() -> None:
    calls: list[tuple[str, Any]] = []

    class Client:
        def _sync(self, name):
            raise AssertionError(f"sync {name} must not run when async binding exists")

        async def ls_async(self, path, ctx=None, **options):
            calls.append(("ls", (path, ctx, options)))
            return []

        async def rm_async(self, path, recursive=False, force=True, *, ctx=None):
            calls.append(("rm", (path, recursive, force, ctx)))
            return {"message": "deleted"}

        async def mv_async(self, old_path, new_path, *, ctx=None):
            calls.append(("mv", (old_path, new_path, ctx)))
            return {"message": "renamed"}

        async def stat_async(self, path, *, ctx=None):
            calls.append(("stat", (path, ctx)))
            return {"isDir": False}

        async def ensure_parent_dirs_async(self, path, mode="755", *, ctx=None):
            calls.append(("ensure_parent_dirs", (path, ctx)))
            return {"message": "parent directories ensured"}

        async def copy_within_mount_async(self, src, dst, *, ctx=None):
            calls.append(("copy_within_mount", (src, dst, ctx)))
            return {"performed": True}

        async def grep_async(self, **kwargs):
            calls.append(("grep", kwargs))
            return {"matches": [], "count": 0}

        async def grep_files_async(self, paths, **kwargs):
            calls.append(("grep_files", (paths, kwargs)))
            return {"matches": [], "count": 0, "files_scanned": len(paths)}

        async def tree_directory_async(self, path, ctx=None, **options):
            calls.append(("tree_directory", (path, ctx, options)))
            return []

        async def glob_directory_async(self, path, pattern, ctx=None, **options):
            calls.append(("glob_directory", (path, pattern, ctx, options)))
            return {"entries": [], "next_token": None}

        def ls(self, *args, **kwargs):
            self._sync("ls")

        def rm(self, *args, **kwargs):
            self._sync("rm")

        def mv(self, *args, **kwargs):
            self._sync("mv")

        def grep(self, *args, **kwargs):
            self._sync("grep")

        def grep_files(self, *args, **kwargs):
            self._sync("grep_files")

        def tree_directory(self, *args, **kwargs):
            self._sync("tree_directory")

        def glob_directory(self, *args, **kwargs):
            self._sync("glob_directory")

    agfs = AsyncAGFSClient(Client())
    acct = {"account_id": "acct"}
    assert await agfs.ls("/local/acct/data", offset=2, limit=3, sort_by="name") == []
    assert await agfs.rm("/local/acct/data/f", recursive=True, force=False) == {"message": "deleted"}
    assert await agfs.mv("/local/acct/a", "/local/acct/b") == {"message": "renamed"}
    assert await agfs.grep(path="/local/acct/data", pattern="needle") == {"matches": [], "count": 0}
    assert await agfs.grep_files(["/local/acct/data/a", "/local/acct/data/b"], pattern="x") == {
        "matches": [],
        "count": 0,
        "files_scanned": 2,
    }
    assert await agfs.tree_directory("/local/acct/data", offset=1, sort_by="name") == []
    assert await agfs.glob_directory("/local/acct/data", "*.md", page_size=10) == {
        "entries": [],
        "next_token": None,
    }
    await agfs.cp("/local/acct/a", "/local/acct/b", allow_same_mount_fast_path=True)

    assert calls == [
        (
            "ls",
            (
                "/local/acct/data",
                acct,
                {"offset": 2, "limit": 3, "sort_by": "name", "sort_order": "asc"},
            ),
        ),
        ("rm", ("/local/acct/data/f", True, False, acct)),
        ("mv", ("/local/acct/a", "/local/acct/b", acct)),
        (
            "grep",
            {"path": "/local/acct/data", "pattern": "needle", "ctx": {"account_id": "acct"}},
        ),
        (
            "grep_files",
            (
                ["/local/acct/data/a", "/local/acct/data/b"],
                {"pattern": "x", "ctx": {"account_id": "acct"}},
            ),
        ),
        (
            "tree_directory",
            (
                "/local/acct/data",
                acct,
                {
                    "show_hidden": False,
                    "node_limit": None,
                    "level_limit": None,
                    "offset": 1,
                    "sort_by": "name",
                    "sort_order": "asc",
                },
            ),
        ),
        (
            "glob_directory",
            (
                "/local/acct/data",
                "*.md",
                acct,
                {
                    "show_hidden": False,
                    "page_size": 10,
                    "level_limit": None,
                    "continuation_token": None,
                },
            ),
        ),
        ("stat", ("/local/acct/a", acct)),
        ("ensure_parent_dirs", ("/local/acct/b", acct)),
        ("copy_within_mount", ("/local/acct/a", "/local/acct/b", acct)),
    ]


@pytest.mark.asyncio
async def test_data_plane_methods_require_native_async_bindings() -> None:
    class Client:
        def read(self, *args, **kwargs):
            raise AssertionError("sync fallback must not be used")

    agfs = AsyncAGFSClient(Client())
    with pytest.raises(AttributeError, match="read_async"):
        await agfs.read("/local/acct/data/file.txt")


@pytest.mark.asyncio
async def test_write_defers_cancellation_until_native_binding_completes() -> None:
    started = asyncio.Event()
    finish = asyncio.Event()
    completed = False

    class Client:
        async def write_async(self, path, data, max_retries=3, *, ctx=None):
            del path, data, max_retries, ctx
            nonlocal completed
            started.set()
            await finish.wait()
            completed = True
            return "written"

    agfs = AsyncAGFSClient(Client())
    task = asyncio.create_task(agfs.write("/local/acct/data/file.txt", b"x"))
    await started.wait()
    task.cancel()
    await asyncio.sleep(0)

    assert not task.done()
    assert not completed

    finish.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert completed


@pytest.mark.asyncio
async def test_pathlock_release_prefers_native_async_binding() -> None:
    calls: list[tuple[str, dict[str, str], dict[str, Any]]] = []

    class Client:
        async def pathlock_release_async(self, ctx, lease):
            calls.append(("async_release", ctx, lease))

        def pathlock_release(self, ctx, lease):
            raise AssertionError("sync fallback must not run when async binding exists")

    agfs = AsyncAGFSClient(Client())
    lease = {"lease_ref": "lease-1"}
    await agfs.pathlock_release(lease, fs_ctx={"account_id": "acct"})

    assert calls == [("async_release", {"account_id": "acct"}, lease)]


@pytest.mark.asyncio
async def test_pathlock_release_requires_native_async_binding() -> None:
    class Client:
        def pathlock_release(self, ctx, lease):
            raise AssertionError("sync fallback must not be used")

    agfs = AsyncAGFSClient(Client())
    with pytest.raises(AttributeError, match="pathlock_release_async"):
        await agfs.pathlock_release({"lease_ref": "lease-1"})


@pytest.mark.asyncio
async def test_pathlock_release_defers_cancellation_until_binding_completes() -> None:
    started = asyncio.Event()
    finish = asyncio.Event()
    completed = False

    class Client:
        async def pathlock_release_async(self, ctx, lease):
            nonlocal completed
            started.set()
            await finish.wait()
            completed = True

    agfs = AsyncAGFSClient(Client())
    task = asyncio.create_task(agfs.pathlock_release({"lease_ref": "lease-1"}))
    await started.wait()
    task.cancel()
    await asyncio.sleep(0)

    assert not task.done()
    assert not completed

    finish.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert completed
