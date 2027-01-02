from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from openviking.privacy.data_policy import UserDataPolicyService
from openviking.server.identity import RequestContext, Role
from openviking.storage.viking_fs import VikingFS
from openviking_cli.session.user_id import UserIdentifier


@pytest.mark.asyncio
async def test_admin_frozen_file_restore_checks_missing_final_destination():
    from openviking_cli.exceptions import PermissionDeniedError

    fs = VikingFS(agfs=_FakeAGFS())
    raw = AsyncMock()
    fs._async_agfs = raw
    ctx = RequestContext(user=UserIdentifier("acme", "agent"), role=Role.USER)
    policies = UserDataPolicyService(fs)
    policies.bind_account_store(
        SimpleNamespace(
            get_frozen_files=AsyncMock(return_value=("viking://user/agent/skills/a.md",))
        )
    )
    fs.set_data_policy_service(policies)
    with pytest.raises(PermissionDeniedError):
        await fs._ensure_restore_plan_access(
            {"diff": {"to_write": [{"path": "skills/a.md"}], "to_delete": []}},
            tree_dir="user/agent",
            ctx=ctx,
        )
    raw.stat.assert_not_awaited()


async def test_frozen_checks_load_target_users_once_and_skip_other_namespaces():
    from openviking_cli.exceptions import PermissionDeniedError

    fs = VikingFS(agfs=_FakeAGFS())
    reader = AsyncMock(side_effect=lambda account, user: (f"viking://user/{user}/skills/keep.md",))
    lister = AsyncMock()
    policies = UserDataPolicyService(fs)
    policies.bind_account_store(SimpleNamespace(get_frozen_files=reader, list_frozen_files=lister))
    fs.set_data_policy_service(policies)
    ctx = RequestContext(user=UserIdentifier("acme", "admin"), role=Role.ROOT)
    await fs._ensure_file_changes_allowed(["viking://resources/project/a.md"], ctx)
    reader.assert_not_awaited()
    await fs._ensure_file_changes_allowed(
        [
            "viking://user/alice/skills/a.md",
            "viking://user/bob/skills/a.md",
        ],
        ctx,
    )
    assert reader.await_args_list == [(("acme", "alice"),), (("acme", "bob"),)]
    with pytest.raises(PermissionDeniedError):
        await fs._ensure_file_changes_allowed(["viking://user/bob/skills/keep.md"], ctx)
    assert reader.await_count == 2
    lister.assert_not_awaited()


@pytest.mark.parametrize("uri", ["viking://", "viking://user"])
async def test_recursive_user_roots_check_all_users(uri):
    from openviking_cli.exceptions import PermissionDeniedError

    fs = VikingFS(agfs=_FakeAGFS())
    reader = AsyncMock()
    lister = AsyncMock(return_value={"alice": (), "bob": ("viking://user/bob/skills/keep.md",)})
    policies = UserDataPolicyService(fs)
    policies.bind_account_store(SimpleNamespace(get_frozen_files=reader, list_frozen_files=lister))
    fs.set_data_policy_service(policies)
    ctx = RequestContext(user=UserIdentifier("acme", "admin"), role=Role.ROOT)
    with pytest.raises(PermissionDeniedError):
        await fs._ensure_file_changes_allowed([uri], ctx, recursive=True)
    lister.assert_awaited_once_with("acme")
    reader.assert_not_awaited()
    await fs._ensure_file_changes_allowed(["viking://user/alice/skills/a.md"], ctx)
    reader.assert_not_awaited()


class _FakeAGFS:
    """Minimal synchronous AGFS stub for VikingFS write-path tests."""

    def __init__(self):
        self.storage = {}

    def ensure_parent_dirs(self, path, ctx=None):
        """Pretend parent directories already exist."""
        return None

    async def ensure_parent_dirs_async(self, path, mode="755", *, ctx=None):
        del mode
        self.ensure_parent_dirs(path, ctx=ctx)
        return {"message": "parent directories ensured"}

    def write(self, path, data, ctx=None):
        """Record writes and simulate a successful backend write."""
        self.storage[path] = data
        return path

    async def write_async(self, path, data, max_retries=3, *, ctx=None):
        del max_retries
        self.write(path, data, ctx=ctx)
        return f"Written {len(data)} bytes"

    def read(self, path, ctx=None):
        """Return stored data or raise FileNotFoundError when missing."""
        if path not in self.storage:
            raise FileNotFoundError(path)
        return self.storage[path]

    async def read_async(self, path, offset=0, size=-1, stream=False, *, ctx=None):
        del offset, size, stream
        return self.read(path, ctx=ctx)


class _AsyncAppendAGFS:
    """Async AGFS stub that records append lock ordering."""

    def __init__(self):
        self.events = []

    async def pathlock_acquire_exact(self, path):
        """Record exact acquisition and return an opaque lease ref."""
        lease = {"lease_ref": "lease-1"}
        self.events.append(("acquire", path, lease))
        return lease

    async def pathlock_release(self, lease):
        """Record lease release."""
        self.events.append(("release", lease))

    async def read(self, path, fs_ctx=None):
        """Record reads with propagated fs_ctx and return existing content."""
        self.events.append(("read", path, fs_ctx))
        return b"old"

    async def write(self, path, data, fs_ctx=None):
        """Record writes with propagated fs_ctx."""
        self.events.append(("write", path, data, fs_ctx))
        return len(data)


class _AsyncNativeAppendAGFS:
    """Async AGFS stub that records native append calls."""

    def __init__(self):
        self.calls = []

    async def append(self, path, data, *, fs_ctx=None, auto_pathlock=True):
        """Record the native append without touching storage."""
        self.calls.append((path, bytes(data), fs_ctx, auto_pathlock))
        return f"Appended {len(data)} bytes"


class _AsyncMoveAGFS:
    """Async AGFS stub that records move lock ownership and release."""

    def __init__(self, source_is_dir=False):
        self.acquire_calls = []
        self.tree_calls = []
        self.release_calls = []
        self.rm_calls = []
        self.source_is_dir = source_is_dir

    async def stat(self, path):
        """Return the configured source kind and a missing destination."""
        if path.endswith("/source.md") or path.endswith("/source"):
            return {"isDir": self.source_is_dir}
        if path.endswith("/resources"):
            return {"isDir": True}
        raise FileNotFoundError(path)

    async def ls(self, path):
        return []

    async def pathlock_acquire_batch(
        self,
        requests,
        timeout_secs=0.0,
        owner_lease_ref=None,
    ):
        """Record the operation lease request."""
        self.acquire_calls.append((requests, owner_lease_ref))
        return {
            "lease_ref": "operation-ref",
            "owner_id": (owner_lease_ref["owner_id"] if owner_lease_ref else "operation-owner"),
            "ownership_ref": "operation-ownership",
            "owned": True,
        }

    async def pathlock_acquire_tree(
        self,
        path,
        timeout_secs=0.0,
        owner_lease_ref=None,
    ):
        """Record a temporary Tree extension used only for cleanup."""
        del timeout_secs
        self.tree_calls.append((path, owner_lease_ref))
        return {
            "lease_ref": "cleanup-ref",
            "owner_id": owner_lease_ref["owner_id"],
            "ownership_ref": "cleanup-ownership",
            "owned": True,
        }

    async def pathlock_release(self, lease):
        """Record operation lease release."""
        self.release_calls.append(lease)

    async def rm(self, path, recursive=False, fs_ctx=None):
        """Accept source removal under the operation lease."""
        self.rm_calls.append((path, recursive, fs_ctx))
        return {"path": path, "recursive": recursive, "fs_ctx": fs_ctx}


def _default_ctx() -> RequestContext:
    """Return a stable root request context for pathlock fs_ctx tests."""
    return RequestContext(user=UserIdentifier.the_default_user(), role=Role(Role.ROOT))


@pytest.mark.parametrize(
    ("final_path", "temp_path"),
    [
        (
            "/local/default/resources/.abstract.md",
            "/local/default/temp/.encrypt_stage/1ea2c4fea9d85474a57fd03cac44d3bbe7c85fd6eb3c678c54044c4f49ecdbf7.encrypt",
        ),
        (
            "/local/default/resources/note.md",
            "/local/default/temp/.encrypt_stage/571a25aab6e6bca05a60a6e4aec646389a9ac38237daf55ceda4f72f3d1b4afe.encrypt",
        ),
        (
            "/s3/bucket/docs/a.md",
            "/s3/bucket/temp/.encrypt_stage/2a95445c0cdc88c4efdf32724651d61f72990a95d445fe0ce146150e39e5630d.encrypt",
        ),
        (
            "/note.md",
            "/temp/.encrypt_stage/71f3eca3f3ad54df082026dd6b40f2f3b2c2ba67b51bb5d24fda5632044c3228.encrypt",
        ),
        (
            ".abstract.md",
            "/temp/.encrypt_stage/2f3429bdbec8a484aec67cd1584e5dd64d8cf139d2fc4b4cca97d9cdc9b66ad3.encrypt",
        ),
    ],
)
def test_encrypted_temp_path_mapping_matches_rust(final_path, temp_path):
    """Keep Python temp-path mapping aligned with the Rust encryption wrapper."""
    fs = VikingFS(agfs=_FakeAGFS(), encryptor=object())
    assert fs._encrypted_temp_path(final_path) == temp_path


def test_pathlock_fs_ctx_rejects_malformed_explicit_lease():
    """An explicit malformed lease must fail instead of enabling a new auto-lock."""
    fs = VikingFS(agfs=_FakeAGFS())

    with pytest.raises(ValueError, match="lease_ref"):
        fs._pathlock_fs_ctx(_default_ctx(), {})


@pytest.mark.asyncio
async def test_append_file_holds_exact_lease_across_read_and_write(monkeypatch):
    """append_file should keep read and rewrite inside one exact pathlock lease."""
    fake = _AsyncAppendAGFS()
    fs = VikingFS(agfs=_FakeAGFS())
    fs._async_agfs = fake  # type: ignore[assignment]

    async def ensure_parent_dirs(path, ctx=None, lease_ref=None):
        """Record parent creation boundary without touching storage."""
        fake.events.append(("ensure_parent", path, lease_ref))

    monkeypatch.setattr(fs, "_ensure_parent_dirs", ensure_parent_dirs)
    monkeypatch.setattr(fs, "_ensure_access", AsyncMock())
    monkeypatch.setattr(
        fs,
        "_uri_to_path",
        lambda _uri, **_kwargs: "/local/default/resources/a.md",
    )
    monkeypatch.setattr(fs, "_ctx_or_default", lambda _ctx=None: _default_ctx())

    await fs.append_file("viking://a.md", "+new")

    assert fake.events[0] == ("ensure_parent", "/local/default/resources/a.md", None)
    assert fake.events[1][0] == "acquire"
    assert fake.events[2][0:2] == ("read", "/local/default/resources/a.md")
    assert fake.events[2][2]["lease_ref"] == "lease-1"
    assert fake.events[3][0:3] == (
        "write",
        "/local/default/resources/a.md",
        b"old+new",
    )
    assert fake.events[3][3]["lease_ref"] == "lease-1"
    assert fake.events[4] == ("release", {"lease_ref": "lease-1"})


class _AsyncBusyAppendAGFS:
    """Async AGFS stub whose exact lock is already held by another writer."""

    def __init__(self):
        self.released = []

    async def pathlock_acquire_exact(self, path):
        """Refuse the lease the way the native fail-fast lock layer does."""
        from openviking.storage.errors import LockAcquisitionError

        raise LockAcquisitionError("lock acquire timed out after 0ms")

    async def pathlock_release(self, lease):
        """Record any release attempt."""
        self.released.append(lease)

    async def read(self, path, fs_ctx=None):
        """Return existing content; the acquire must fail first."""
        return b"old"

    async def write(self, path, data, fs_ctx=None):
        """Record a write that must not be reached."""
        raise AssertionError("write must not run when the lease was refused")


@pytest.mark.asyncio
async def test_append_file_surfaces_lock_conflict_as_conflict(monkeypatch):
    """A busy exact lock must reach the client as CONFLICT, not as an unmappable IOError.

    ``append_file`` collapses every failure into a bare ``IOError``. ``map_exception``
    has no branch for ``OSError``, so the server falls through to its 500 handler and
    the retryable conflict the API otherwise advertises is lost.
    """
    from openviking.server.error_mapping import map_exception

    fs = VikingFS(agfs=_FakeAGFS())
    fs._async_agfs = _AsyncBusyAppendAGFS()  # type: ignore[assignment]

    monkeypatch.setattr(fs, "_ensure_access", AsyncMock())
    monkeypatch.setattr(fs, "_uri_to_path", lambda _uri, **_kwargs: "/local/default/resources/a.md")
    monkeypatch.setattr(fs, "_ctx_or_default", lambda _ctx=None: _default_ctx())
    monkeypatch.setattr(fs, "_ensure_parent_dirs", AsyncMock())

    with pytest.raises(Exception) as caught:
        await fs.append_file("viking://a.md", "+new")

    mapped = map_exception(caught.value, resource="viking://a.md", resource_type="file")
    assert mapped is not None, (
        f"{caught.value!r} is unmappable, so the router answers 500 INTERNAL "
        "instead of a retryable conflict"
    )
    assert mapped.code == "CONFLICT"
    assert mapped.details["conflict_type"] == "path_busy"
    assert mapped.details["retryable"] is True


@pytest.mark.asyncio
async def test_append_file_bytes_uses_native_append_with_outer_lease(monkeypatch):
    """append_file_bytes must reuse the held lease and never read/rewrite history."""
    fake = _AsyncNativeAppendAGFS()
    fs = VikingFS(agfs=_FakeAGFS())
    fs._async_agfs = fake  # type: ignore[assignment]
    ensure_parent_dirs = AsyncMock()

    monkeypatch.setattr(fs, "_ensure_parent_dirs", ensure_parent_dirs)
    monkeypatch.setattr(fs, "_ensure_access", AsyncMock())
    monkeypatch.setattr(
        fs,
        "_uri_to_path",
        lambda _uri, **_kwargs: "/local/default/resources/a.md",
    )
    monkeypatch.setattr(fs, "_ctx_or_default", lambda _ctx=None: _default_ctx())
    monkeypatch.setattr(fs, "_notify_post_write", AsyncMock())
    from openviking.storage.viking_fs import _ops as viking_ops

    exists_before = AsyncMock()
    monkeypatch.setattr(viking_ops, "file_exists_before", exists_before)

    lease = {"lease_ref": "outer-ref"}
    await fs.append_file_bytes(
        "viking://a.md",
        b"new-jsonl\n",
        ctx=_default_ctx(),
        lease_ref=lease,
        auto_pathlock=False,
    )

    ensure_parent_dirs.assert_not_awaited()
    exists_before.assert_not_awaited()
    assert fake.calls == [
        (
            "/local/default/resources/a.md",
            b"new-jsonl\n",
            {"account_id": "default", "lease_ref": "outer-ref"},
            False,
        )
    ]


@pytest.mark.asyncio
async def test_mv_extends_outer_lease_with_owned_capability(monkeypatch):
    """Move must acquire uncovered source locks with the outer owned capability."""
    fake = _AsyncMoveAGFS()
    fs = VikingFS(agfs=_FakeAGFS())
    fs._async_agfs = fake  # type: ignore[assignment]
    outer = {
        "lease_ref": "outer-ref",
        "owner_id": "outer-owner",
        "ownership_ref": "outer-ownership",
        "owned": True,
    }
    copied_with = []

    monkeypatch.setattr(fs, "_ensure_access", AsyncMock())
    monkeypatch.setattr(
        fs,
        "_uri_to_path",
        lambda uri, **_kwargs: (
            "/local/default/temp/source.md"
            if uri == "viking://temp/source.md"
            else "/local/default/resources/target.md"
        ),
    )
    monkeypatch.setattr(fs, "_delete_from_vector_store", AsyncMock())
    monkeypatch.setattr(fs, "_update_vector_store_uris", AsyncMock())

    async def record_copy(**kwargs):
        """Record the lease used by the copy stage."""
        copied_with.append(kwargs["lease_ref"])

    monkeypatch.setattr(fs, "_copy_for_mv", record_copy)

    await fs.mv(
        "viking://temp/source.md",
        "viking://resources/target.md",
        ctx=_default_ctx(),
        lease_ref=outer,
    )

    assert fake.acquire_calls[0][1] == outer
    assert copied_with[0]["lease_ref"] == "operation-ref"
    assert fake.release_calls == [copied_with[0]]


@pytest.mark.asyncio
async def test_directory_mv_locks_source_and_destination_subtrees(monkeypatch):
    """Directory move covers both subtrees without locking unrelated siblings."""
    fake = _AsyncMoveAGFS(source_is_dir=True)
    fs = VikingFS(agfs=_FakeAGFS())
    fs._async_agfs = fake  # type: ignore[assignment]

    monkeypatch.setattr(fs, "_ensure_access", AsyncMock())
    monkeypatch.setattr(
        fs,
        "_uri_to_path",
        lambda uri, **_kwargs: (
            "/local/default/temp/source"
            if uri == "viking://temp/source"
            else "/local/default/resources/target"
        ),
    )
    monkeypatch.setattr(fs, "_delete_from_vector_store", AsyncMock())
    monkeypatch.setattr(fs, "_update_vector_store_uris", AsyncMock())
    monkeypatch.setattr(fs, "_copy_for_mv", AsyncMock())

    await fs.mv(
        "viking://temp/source",
        "viking://resources/target",
        ctx=_default_ctx(),
    )

    assert fake.acquire_calls[0][0] == [
        {"path": "/local/default/temp/source", "kind": "tree"},
        {"path": "/local/default/resources/target", "kind": "tree"},
    ]


@pytest.mark.asyncio
async def test_directory_mv_reuses_target_tree_for_vector_failure_cleanup(monkeypatch):
    """Vector failure cleans the target under the existing destination Tree lease."""
    fake = _AsyncMoveAGFS(source_is_dir=True)
    fs = VikingFS(agfs=_FakeAGFS())
    fs._async_agfs = fake  # type: ignore[assignment]
    monkeypatch.setattr(
        fs, "_prepare_vector_store_uris", AsyncMock(return_value=SimpleNamespace(source_records=()))
    )

    monkeypatch.setattr(fs, "_ensure_access", AsyncMock())
    monkeypatch.setattr(
        fs,
        "_uri_to_path",
        lambda uri, **_kwargs: (
            "/local/default/temp/source"
            if uri == "viking://temp/source"
            else "/local/default/resources/target"
        ),
    )
    monkeypatch.setattr(fs, "_delete_from_vector_store", AsyncMock())
    monkeypatch.setattr(
        fs,
        "_update_vector_store_uris",
        AsyncMock(side_effect=RuntimeError("vector update failed")),
    )
    monkeypatch.setattr(fs, "_copy_for_mv", AsyncMock())

    with pytest.raises(RuntimeError, match="vector update failed"):
        await fs.mv(
            "viking://temp/source",
            "viking://resources/target",
            ctx=_default_ctx(),
        )

    assert fake.tree_calls == []
    assert fake.rm_calls[0][2]["lease_ref"] == "operation-ref"
    assert fake.release_calls == [
        {
            "lease_ref": "operation-ref",
            "owner_id": "operation-owner",
            "ownership_ref": "operation-ownership",
            "owned": True,
        },
    ]
