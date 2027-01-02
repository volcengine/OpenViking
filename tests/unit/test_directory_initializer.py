import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, call

import pytest

from openviking.core.directories import PRESET_DIRECTORIES, DirectoryInitializer
from openviking.core.global_policy import parse_global_policy
from openviking.core.namespace import (
    canonical_user_root,
    is_session_uri,
    may_include_hidden_actor_peers,
)
from openviking.server.identity import RequestContext, Role
from openviking.service.core import OpenVikingService
from openviking.storage.abstract_overview import parse_abstract_overview
from openviking.storage.errors import LockAcquisitionError, ResourceBusyError
from openviking.storage.queuefs.embedding_msg import EmbeddingMsg
from openviking.storage.queuefs.embedding_queue import EmbeddingQueue
from openviking.storage.queuefs.queue_manager import QueueManager
from openviking.storage.viking_fs import VikingFS
from openviking.storage.vikingdb_manager import VikingDBManager
from openviking.system_assets import SYSTEM_ASSETS_DIR
from openviking_cli.exceptions import FailedPreconditionError, PermissionDeniedError
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config.vectordb_config import VectorDBBackendConfig
from tests.utils.mock_agfs import MockLocalAGFS

MEMORY_DIRECTORIES = ("preferences", "entities", "events", "cases", "trajectories", "experiences")


class _FakeVikingDB:
    def __init__(self):
        self.embedding_messages = []
        self.get_calls = []

    async def get(self, ids, ctx):
        self.get_calls.append((ids, ctx))
        return []

    async def enqueue_embedding_msg(self, message):
        self.embedding_messages.append(message)


class _FakeVikingFS:
    def __init__(self):
        self.contexts = {}
        self.directories = set()
        self.write_leases = []
        self.files = {}
        self._async_agfs = SimpleNamespace(
            pathlock_acquire_exact=AsyncMock(return_value={"lease_ref": "policy-init"}),
            pathlock_acquire_tree=AsyncMock(return_value={"lease_ref": "agent-init"}),
            pathlock_release=AsyncMock(),
        )

    def _uri_to_path(self, uri, ctx=None):
        return "/local/acme/" + uri.removeprefix("viking://")

    async def stat_raw(self, uri, ctx):
        if uri in self.contexts or uri in self.directories:
            return {"isDir": True}
        raise FileNotFoundError(uri)

    async def mkdir(self, uri, *, exist_ok, ctx, lease_ref):
        self.directories.add(uri)
        self.write_leases.append(lease_ref)

    async def read_file(self, uri, ctx):
        if uri in self.files:
            return self.files[uri]
        directory, filename = uri.rsplit("/", 1)
        name = filename.removeprefix(".").removesuffix(".md")
        if directory not in self.contexts or name not in self.contexts[directory]:
            raise FileNotFoundError(uri)
        return self.contexts[directory][name]

    async def write_file(self, uri, content, **kwargs):
        self.files[uri] = content

    async def write_context(
        self, uri, abstract="", overview="", is_leaf=False, ctx=None, *, lease_ref=None
    ):
        if ctx.actor_peer_id and may_include_hidden_actor_peers(uri, ctx):
            raise PermissionError(f"actor peer cannot mutate {uri}")
        context = self.contexts.setdefault(uri, {})
        if abstract:
            context["abstract"] = abstract
        if overview:
            context["overview"] = overview
        context["is_leaf"] = is_leaf
        self.write_leases.append(lease_ref)


@pytest.fixture
def bootstrap_embeddings(monkeypatch):
    messages = []

    async def capture(_manager, message):
        messages.append(message)
        return True

    monkeypatch.setattr(VikingDBManager, "enqueue_embedding_msg", capture)
    return messages


@pytest.mark.asyncio
async def test_new_collection_labels_preset_embeddings(bootstrap_embeddings, service):
    preset = [
        msg for msg in bootstrap_embeddings if msg.context_data["uri"] == "viking://resources"
    ]
    assert len(preset) == 2
    assert {msg.dashboard_source_type for msg in preset} == {"create_collection"}


@pytest.mark.asyncio
async def test_initialize_account_workspace_batches_preset_directories(monkeypatch):
    vikingdb = _FakeVikingDB()
    viking_fs = _FakeVikingFS()
    viking_fs.contexts["viking://agent"] = {}
    viking_fs.contexts["viking://agent/tools"] = {"abstract": "Existing tool configuration"}
    initializer = DirectoryInitializer(vikingdb, viking_fs=viking_fs)
    ctx = RequestContext(user=UserIdentifier("acme", "alice"), role=Role.ADMIN)
    memory_root = f"{canonical_user_root(ctx)}/memories"
    existing_overview_uri = f"{memory_root}/preferences"
    existing_overview = {"overview": "Existing preferences overview"}
    viking_fs.contexts[existing_overview_uri] = existing_overview.copy()
    legacy_files = {f"{memory_root}/{name}.md": f"Old {name}" for name in ("soul", "identity")}
    viking_fs.files.update(legacy_files)

    account_count, user_count = await initializer.initialize_account_workspace(ctx)
    assert viking_fs.files == legacy_files
    viking_fs.files[f"{memory_root}/soul.md"] = "Custom agent instructions"

    user_root = canonical_user_root(ctx)
    expected_user_uris = {
        user_root,
        *(f"{user_root}/{child.path}" for child in PRESET_DIRECTORIES["user"].children),
    }
    expected_agent_uris = {
        "viking://agent",
        "viking://agent/skills",
        "viking://agent/tools",
    }
    expected_memory_uris = {f"{memory_root}/{name}" for name in MEMORY_DIRECTORIES}
    indexed_uris = {"viking://resources", *expected_agent_uris, *expected_user_uris}
    expected_context_uris = indexed_uris | {existing_overview_uri}
    assert account_count == 4
    assert user_count == len(expected_user_uris | expected_memory_uris) - 1
    assert viking_fs.directories == (
        expected_memory_uris
        - {existing_overview_uri}
        | {"viking://buckets", "viking://buckets/temp", "viking://buckets/user"}
    )
    assert set(viking_fs.contexts) == expected_context_uris
    for uri in expected_agent_uris:
        assert viking_fs.contexts[uri]["abstract"]
        assert viking_fs.contexts[uri]["overview"]
    assert viking_fs.contexts[existing_overview_uri] == existing_overview
    assert viking_fs.contexts["viking://agent/tools"]["abstract"] == "Existing tool configuration"
    assert len(vikingdb.get_calls) == 1

    assert await initializer.initialize_account_directories(ctx) == 0
    assert set(viking_fs.contexts) == expected_context_uris
    vectorized_uris = {uri for uri in indexed_uris if not is_session_uri(uri)}
    assert len(vikingdb.get_calls[0][0]) == 2 * len(vectorized_uris)
    assert len(vikingdb.embedding_messages) == 2 * len(vectorized_uris)
    for message in vikingdb.embedding_messages:
        uri = message.context_data["uri"]
        if uri in expected_agent_uris:
            name = "abstract" if message.context_data["level"] == 0 else "overview"
            assert message.message == viking_fs.contexts[uri][name]
            assert message.context_data["parent_uri"] == (
                None if uri == "viking://agent" else "viking://agent"
            )

    malformed_abstract = "---\ndirectory: viking://resources/\n"
    viking_fs.contexts["viking://resources"]["abstract"] = malformed_abstract

    second_account_count, second_user_count = await initializer.initialize_account_workspace(ctx)

    assert (second_account_count, second_user_count) == (0, 0)
    assert viking_fs.files == {
        **legacy_files,
        f"{memory_root}/soul.md": "Custom agent instructions",
    }
    assert viking_fs.contexts["viking://resources"]["abstract"] == malformed_abstract
    assert set(viking_fs.contexts) == expected_context_uris
    assert len(vikingdb.get_calls) == 1

    storage_error = PermissionError("storage access denied")
    monkeypatch.setattr(viking_fs, "read_file", AsyncMock(side_effect=storage_error))
    with pytest.raises(PermissionError) as exc_info:
        await initializer.initialize_account_workspace(ctx)
    assert exc_info.value is storage_error


@pytest.mark.asyncio
async def test_global_policy_language_applies_only_to_new_files():
    fs = _FakeVikingFS()
    initializer = DirectoryInitializer(_FakeVikingDB(), viking_fs=fs)
    initializer.user_config_defaults.preset_global_policy = True
    alice = RequestContext(user=UserIdentifier("acme", "alice"), role=Role.ADMIN)
    bob = RequestContext(user=UserIdentifier("acme", "bob"), role=Role.USER)

    await initializer.initialize_account_workspace(alice)
    initializer.user_config_defaults.global_policy_language = "zh-CN"
    await initializer.initialize_user_directories(alice)
    await initializer.initialize_user_directories(bob)

    english = parse_global_policy(fs.files["viking://user/alice/GLOBAL_POLICY.md"])
    chinese = parse_global_policy(fs.files["viking://user/bob/GLOBAL_POLICY.md"])
    assert english.body.lstrip().startswith("# Note to Global Agent")
    assert chinese.body.lstrip().startswith("# 给 Global Agent 的留言")
    assert chinese.rules == english.rules


@pytest.mark.asyncio
async def test_initialize_user_directories_ignores_actor_peer_view_for_preset_structure(tmp_path):
    vikingdb = _FakeVikingDB()
    agfs = MockLocalAGFS(root_path=tmp_path)
    viking_fs = VikingFS(agfs)
    deletion_guard = AsyncMock(return_value=False)
    viking_fs.set_deletion_guard(deletion_guard)
    sanitizer = SimpleNamespace(
        sanitize_for_write=AsyncMock(
            side_effect=lambda content, **kwargs: content.replace("User scope.", "Sanitized scope.")
        )
    )
    viking_fs.set_privacy_sanitizer(sanitizer)
    initializer = DirectoryInitializer(vikingdb, viking_fs=viking_fs)
    ctx = RequestContext(
        user=UserIdentifier("acme", "support-bot"),
        role=Role.USER,
        actor_peer_id="customer-a",
    )

    count = await initializer.initialize_user_directories(ctx)

    user_root = canonical_user_root(ctx)
    expected_uris = {
        user_root,
        *(f"{user_root}/{child.path}" for child in PRESET_DIRECTORIES["user"].children),
    }
    assert count == len(expected_uris) + len(MEMORY_DIRECTORIES)
    root_path = agfs._resolve(viking_fs._uri_to_path(user_root, ctx=ctx))
    assert all((root_path / "memories" / name).is_dir() for name in MEMORY_DIRECTORIES)
    assert {str(path.relative_to(root_path)) for path in root_path.rglob("*.md")} == {
        f"{uri.removeprefix(user_root + '/')}/{filename}" if uri != user_root else filename
        for uri in expected_uris
        for filename in (".abstract.md", ".overview.md")
    } | {"memories/soul.md"}
    assert (root_path / "memories/soul.md").read_text() == (
        SYSTEM_ASSETS_DIR / "memory" / "soul.md"
    ).read_text()
    assert "Sanitized scope." in (root_path / ".abstract.md").read_text()
    assert (
        parse_abstract_overview((root_path / ".abstract.md").read_text()).metadata["maintenance"]
        == "manual"
    )
    assert (
        "maintenance"
        not in parse_abstract_overview((root_path / ".overview.md").read_text()).metadata
    )

    with pytest.raises(PermissionDeniedError):
        await viking_fs.write_context(user_root, abstract="blocked", ctx=ctx)
    deletion_guard.return_value = True
    with pytest.raises(FailedPreconditionError):
        await initializer.initialize_user_directories(
            RequestContext(user=UserIdentifier("acme", "deleted-user"), role=Role.USER)
        )
    assert not agfs._resolve("/local/acme/user/deleted-user").exists()


@pytest.mark.asyncio
async def test_system_assets_sync_only_for_account_initialization(monkeypatch):
    synchronizer = SimpleNamespace(sync=AsyncMock())
    viking_fs = _FakeVikingFS()
    lease = {"lease_ref": "account-init"}
    agfs = SimpleNamespace(
        pathlock_acquire_tree=AsyncMock(return_value=lease),
        pathlock_release=AsyncMock(),
    )
    viking_fs._async_agfs = agfs
    viking_fs._uri_to_path = lambda uri, ctx: (
        f"/local/{ctx.account_id}/{uri.removeprefix('viking://')}".rstrip("/")
    )
    initializer = DirectoryInitializer(
        _FakeVikingDB(),
        viking_fs=viking_fs,
        system_asset_synchronizer=synchronizer,
    )
    service = OpenVikingService.__new__(OpenVikingService)
    service._initialized = True
    service._viking_fs = viking_fs
    service._directory_initializer = initializer
    ctx = RequestContext(user=UserIdentifier("acme", "alice"), role=Role.ADMIN)

    await initializer.initialize_account_workspace(ctx, sync_system_assets=False)
    synchronizer.sync.assert_not_awaited()
    assert all(value is None for value in viking_fs.write_leases)
    agfs.pathlock_acquire_tree.reset_mock()
    agfs.pathlock_release.reset_mock()

    viking_fs.contexts.clear()
    viking_fs.directories.clear()
    viking_fs.write_leases.clear()
    account_count = 4
    user_count = 1 + len(PRESET_DIRECTORIES["user"].children) + len(MEMORY_DIRECTORIES)
    assert await service.initialize_account_workspace(ctx) == (account_count, user_count)
    agfs.pathlock_acquire_tree.assert_awaited_once_with("/local/acme", timeout_secs=10.0)
    agfs.pathlock_release.assert_awaited_once_with(lease)
    assert viking_fs.write_leases == [lease] * (account_count + user_count + 3)
    await initializer.initialize_account_directories(ctx)
    await initializer.initialize_user_directories(ctx)

    assert synchronizer.sync.await_args_list == [call(ctx, lease_ref=lease), call(ctx)]

    agfs.pathlock_acquire_tree.reset_mock()
    agfs.pathlock_release.reset_mock()
    viking_fs.contexts.clear()
    viking_fs.directories.clear()
    viking_fs.write_leases.clear()
    assert await service.initialize_account_workspace(ctx, lease_ref=lease) == (
        account_count,
        user_count,
    )
    agfs.pathlock_acquire_tree.assert_not_awaited()
    agfs.pathlock_release.assert_not_awaited()
    assert viking_fs.write_leases == [lease] * (account_count + user_count + 3)

    for error in (OSError("asset write failed"), asyncio.CancelledError()):
        synchronizer.sync.side_effect = error
        with pytest.raises(type(error)):
            await service.initialize_account_workspace(ctx)
    assert agfs.pathlock_release.await_args_list == [call(lease)] * 2

    viking_fs.contexts.clear()
    viking_fs.directories.clear()
    viking_fs.write_leases.clear()
    agfs.pathlock_acquire_tree.reset_mock()
    agfs.pathlock_release.reset_mock()
    assert await service.initialize_user_directories(ctx) == user_count
    agfs.pathlock_acquire_tree.assert_awaited_once_with("/local/acme/user/alice")
    assert viking_fs.write_leases == [lease] * user_count
    agfs.pathlock_release.assert_awaited_once_with(lease)

    for error in (OSError("directory read failed"), asyncio.CancelledError()):
        monkeypatch.setattr(viking_fs, "read_file", AsyncMock(side_effect=error))
        with pytest.raises(type(error)):
            await service.initialize_user_directories(ctx)
    assert agfs.pathlock_release.await_args_list == [call(lease)] * 3

    agfs.pathlock_acquire_tree.side_effect = LockAcquisitionError("busy")
    with pytest.raises(ResourceBusyError) as exc_info:
        await service.initialize_user_directories(ctx)
    assert exc_info.value.uri == "viking://user/alice"
    assert agfs.pathlock_release.await_count == 3


def test_preset_directory_uris_cover_indexed_directories_only():
    from openviking.core.directories import preset_directory_uris

    ctx = RequestContext(user=UserIdentifier("acme", "alice"), role=Role.USER)
    user_root = canonical_user_root(ctx)

    uris = preset_directory_uris(ctx)

    assert {
        "viking://resources",
        "viking://agent",
        "viking://agent/skills",
        user_root,
        f"{user_root}/memories",
        f"{user_root}/resources",
        f"{user_root}/privacy",
        f"{user_root}/peers",
    } <= uris
    assert f"{user_root}/memories/preferences" not in uris
    assert "viking://resources/proj" not in uris


@pytest.mark.asyncio
async def test_account_workspace_failure_joins_started_index_enqueues_before_release():
    fs = _FakeVikingFS()
    db = _FakeVikingDB()
    service = OpenVikingService.__new__(OpenVikingService)
    service._initialized = True
    service._viking_fs = fs
    service._directory_initializer = DirectoryInitializer(db, viking_fs=fs)
    ctx = RequestContext(user=UserIdentifier("acme", "alice"), role=Role.ADMIN)
    release = asyncio.Event()
    sibling_started = asyncio.Event()
    failure_delivered = asyncio.Event()
    sibling_finished = asyncio.Event()
    failure = OSError("synthetic queue write failed")

    async def enqueue(message):
        uri, level = message.context_data["uri"], message.context_data["level"]
        if (uri, level) == ("viking://resources", 0):
            await sibling_started.wait()
            failure_delivered.set()
            raise failure
        if (uri, level) == ("viking://resources", 1):
            sibling_started.set()
            await release.wait()
            sibling_finished.set()
        db.embedding_messages.append(message)

    db.enqueue_embedding_msg = enqueue
    init = asyncio.create_task(service.initialize_account_workspace(ctx))
    try:
        await asyncio.wait_for(failure_delivered.wait(), timeout=3)
        done, _ = await asyncio.wait({init}, timeout=0.1)
        assert not done
        fs._async_agfs.pathlock_release.assert_not_awaited()
    finally:
        release.set()
        await asyncio.wait_for(sibling_finished.wait(), timeout=3)
        with pytest.raises(OSError) as exc:
            await asyncio.wait_for(init, timeout=3)

    assert exc.value is failure
    fs._async_agfs.pathlock_release.assert_awaited_once()
    assert len(db.embedding_messages) == len(db.get_calls[0][0]) - 1


@pytest.mark.asyncio
async def test_account_workspace_rejects_failed_queue_write_after_siblings_finish(tmp_path):
    fs = _FakeVikingFS()
    agfs = MockLocalAGFS(root_path=tmp_path)
    queue = EmbeddingQueue(agfs, "/queue", QueueManager.EMBEDDING)
    manager = SimpleNamespace(EMBEDDING=QueueManager.EMBEDDING, get_queue=lambda _: queue)
    db = VikingDBManager(VectorDBBackendConfig(), queue_manager=manager)
    db.get = AsyncMock(return_value=[])
    service = OpenVikingService.__new__(OpenVikingService)
    service._initialized = True
    service._viking_fs = fs
    service._directory_initializer = DirectoryInitializer(db, viking_fs=fs)
    ctx = RequestContext(user=UserIdentifier("acme", "alice"), role=Role.ADMIN)
    sibling_started = asyncio.Event()
    queue_write_failed = asyncio.Event()
    finish_sibling = asyncio.Event()
    sibling_finished = asyncio.Event()

    async def write(path, payload):
        if not path.endswith("/enqueue"):
            return "ok"
        data = EmbeddingMsg.from_json(payload.decode()).context_data
        if (data["uri"], data["level"]) == ("viking://resources", 0):
            await sibling_started.wait()
            queue_write_failed.set()
            raise OSError("synthetic queue write failed")
        if (data["uri"], data["level"]) == ("viking://resources", 1):
            sibling_started.set()
            await finish_sibling.wait()
            sibling_finished.set()
        return "synthetic-id"

    queue._async_agfs.write = write
    init = asyncio.create_task(service.initialize_account_workspace(ctx))
    try:
        await asyncio.wait_for(queue_write_failed.wait(), timeout=3)
        assert not init.done()
        fs._async_agfs.pathlock_release.assert_not_awaited()
    finally:
        finish_sibling.set()
        with pytest.raises(RuntimeError, match="Failed to enqueue preset directory index records"):
            await asyncio.wait_for(init, timeout=3)

    assert sibling_finished.is_set()
    fs._async_agfs.pathlock_release.assert_awaited_once()
