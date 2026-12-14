# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""All-account logical dump integration, using real OVPack and account providers."""

import asyncio
import copy
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from openviking.config.binding import manager_over_source
from openviking.config.scope import ConfigScope, ScopeKind
from openviking.config.source.memory_source import MemoryConfigSource
from openviking.config.validate import ConfigPatchError
from openviking.config.vector import AccountVectorConfigResolver
from openviking.server.account_stores.models import FrozenFileChange, _FrozenFilePolicy
from openviking.server.identity import RequestContext, Role
from openviking.server.store_assembly import build_api_key_manager
from openviking.service.mcp_service import MCPService
from openviking.service.pack_service import PackService
from openviking.storage.acl import AclEntry, AclLevel, AclManager, AclMode, DirectAcl, EffectiveAcl
from openviking.storage.live_context_mount_store import (
    LiveContextMountRecord,
    LiveContextMountStore,
)
from openviking.storage.ovpack.format import sha256_file
from openviking.storage.ovpack.full_dump import FullDump
from openviking.storage.vectordb.collection.collection import Collection
from openviking.storage.vectordb.collection.http_collection import HttpCollection
from openviking.storage.vectordb.collection.local_collection import LocalCollection
from openviking.storage.viking_vector_index_backend import (
    VikingVectorIndexBackend,
    _SingleAccountBackend,
)
from openviking_cli.exceptions import (
    FailedPreconditionError,
    InvalidArgumentError,
    PermissionDeniedError,
)
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config import get_openviking_config, set_openviking_config
from openviking_cli.utils.config.open_viking_config import OpenVikingConfig
from openviking_cli.utils.config.vectordb_config import VectorDBBackendConfig
from tests.misc.test_ovpack_import_policy import (
    FakeBackupVikingFS,
    FakeVectorStore,
    FakeVikingFS,
    _rewrite_ovpack_manifest,
)
from tests.server.account_store_fakes import InMemoryAGFS


@pytest.fixture(autouse=True)
def valid_cluster_models():
    previous = get_openviking_config()
    cluster = OpenVikingConfig.from_dict(
        {
            "vlm": {"provider": "openai", "model": "test-vlm", "api_key": "unused"},
            "embedding": {
                "dense": {
                    "provider": "openai",
                    "model": "test-embedding",
                    "dimension": 4,
                    "api_key": "unused",
                }
            },
            "storage": {"vectordb": {"backend": "local"}},
        }
    )
    set_openviking_config(cluster)
    try:
        yield
    finally:
        set_openviking_config(previous)


class Config:
    def __init__(self):
        self.settings = {}
        self.writes = []

    async def get_settings(self, scope):
        return copy.deepcopy(self.settings.get(scope.key, {}))

    def validate_restore_settings(self, settings):
        if not isinstance(settings, dict):
            raise InvalidArgumentError("settings")

    async def prepare_account_restore(self, account, settings, *, creating=False):
        self.validate_restore_settings(settings)

    async def restore_account_settings(self, account, patch, *, creating=False):
        self.writes.append(account)
        self.settings[account] = {key: value for key, value in patch.items() if value is not None}


def context(account="acct", role=Role.ROOT):
    return RequestContext(UserIdentifier(account, "admin"), role)


async def setup(tmp_path, fs):
    agfs = InMemoryAGFS()
    manager = build_api_key_manager("root-secret", viking_fs=SimpleNamespace(agfs=agfs))
    await manager.load()
    mounts = LiveContextMountStore(tmp_path / "mounts.db")
    pack = PackService(fs, mount_store=mounts)
    pack.set_account_manager(manager)
    config = Config()
    mcp = MCPService(SimpleNamespace(_agfs=agfs), mounts)
    return FullDump(pack, config, mcp), manager


def target_fs():
    fs = FakeVikingFS()
    fs.stat_raw = AsyncMock(side_effect=FileNotFoundError())
    fs._uri_to_path = lambda uri, ctx: "/" + uri.removeprefix("viking://")
    fs._pathlock_fs_ctx = Mock(return_value={})
    fs._async_agfs = SimpleNamespace(
        stat=AsyncMock(side_effect=FileNotFoundError()),
        pathlock_acquire_batch=AsyncMock(return_value={"lease": True}),
        pathlock_release=AsyncMock(),
    )
    return fs


def fail_after_write(operation):
    failed = False

    async def fail_once(*args, **kwargs):
        nonlocal failed
        result = await operation(*args, **kwargs)
        if not failed:
            failed = True
            raise OSError("after write")
        return result

    return fail_once


@pytest.mark.asyncio
@pytest.mark.parametrize("phase", [None, "identity", "content", "mount", "mcp", "frozen"])
async def test_full_dump_roundtrip(tmp_path, monkeypatch, phase):
    source, source_manager = await setup(tmp_path / "source", FakeBackupVikingFS())
    source.pack._viking_fs.binary_files["viking://resources/README.md"] = b"x" * 4096
    fs = target_fs()
    target, target_manager = await setup(tmp_path / "target", fs)
    monkeypatch.setattr(
        "openviking.storage.ovpack.operations._enqueue_direct_vectorization", AsyncMock()
    )
    try:
        for account in ("acct", "second"):
            await source_manager.create_account(account, "admin")
            await source_manager.register_user(account, "reader")
            await source_manager.create_group(account, "team")
            await source_manager.add_group_members(account, "team", ["reader"])
            await source_manager.set_frozen_files(
                account,
                [FrozenFileChange("reader", "memory/policy.md", True)],
                _policy=_FrozenFilePolicy.RESTORE,
            )
            source.config.settings[account] = {"memory": {"extraction_enabled": False}}
            await source.mcp._write_document(
                source.mcp._registry_path(account),
                {
                    "version": 1,
                    "servers": {"test": {"url": "http://mcp", "headers": {"x-key": account}}},
                },
            )
        mount = LiveContextMountRecord(
            node_uri="viking://resources/README.md",
            tool_uri="viking://agent/tools/test/tool.json",
            mcp_name="test",
            tool_name="tool",
            user_id=None,
            args_json="{}",
            input_revision="revision-1",
            created_at="2026-12-14T00:00:00Z",
            data=json.dumps({"title": "Test", "description": None, "timeout_seconds": 10}),
        )
        await source.pack._mount_store.upsert(mount, context())
        path = await source.backup(
            str(tmp_path / "dump"), context(), include_vectors=False, max_part_size=2048
        )
        saved = json.loads((tmp_path / "dump/full-dump.json").read_text())
        assert [record["account_id"] for record in saved["accounts"]] == [
            "acct",
            "default",
            "second",
        ]
        assert "root-secret" not in (tmp_path / "dump/full-dump.json").read_text()
        data = json.loads((tmp_path / "dump/accounts/acct/data/manifest.json").read_text())
        assert data["total_parts"] > 1

        # Existing keys and target-only identities survive; missing account is created without keys.
        await target_manager.create_account("acct", "admin")
        await target_manager.register_user("acct", "extra")
        before = await target_manager.export_account_state("acct")
        target.config.settings["acct"] = {
            "memory": {"extraction_enabled": True},
            "obsolete": {"x": 1},
        }
        replay_order = []
        original = target.pack.restore_full_dump_bundle

        async def restore_data(bundle, prepared, ctx, **kwargs):
            state = await target_manager.export_account_state(ctx.account_id)
            if ctx.account_id != "default":
                assert "reader" in state["users"] and state["groups"]["team"] == ["reader"]
                assert (
                    target.config.settings[ctx.account_id]["memory"]["extraction_enabled"] is False
                )
            replay_order.append(ctx.account_id)
            return await original(bundle, prepared, ctx, **kwargs)

        monkeypatch.setattr(target.pack, "restore_full_dump_bundle", restore_data)
        original_frozen = target_manager.set_frozen_files

        async def restore_frozen(account, changes, **kwargs):
            assert any(ctx.account_id == account for ctx in fs.write_contexts)
            assert (
                "test"
                in (await target.mcp._read_document(target.mcp._registry_path(account)))["servers"]
            )
            return await original_frozen(account, changes, **kwargs)

        monkeypatch.setattr(target_manager, "set_frozen_files", restore_frozen)
        if phase:
            provider, method = {
                "identity": (target_manager, "create_groups"),
                "content": (fs, "write_file_bytes"),
                "mount": (target.pack._mount_store, "restore_snapshot"),
                "mcp": (target.mcp, "_write_document"),
                "frozen": (target_manager, "set_frozen_files"),
            }[phase]
            monkeypatch.setattr(provider, method, fail_after_write(getattr(provider, method)))
            with pytest.raises(OSError, match="after write"):
                await target.restore(path, context(), maintenance=True)
            assert "second" not in target.config.writes
            replay_order.clear()
        previous_writes = fs.written_files.count("viking://resources/README.md")
        from openviking.storage.ovpack import operations

        hashes = Mock(wraps=sha256_file)
        parsed = Mock(wraps=operations.read_manifest)
        monkeypatch.setattr("openviking.storage.ovpack.full_dump.sha256_file", hashes)
        monkeypatch.setattr(operations, "sha256_file", hashes)
        monkeypatch.setattr(operations, "read_manifest", parsed)
        assert await target.restore(path, context(), maintenance=True) == path
        inventory = json.loads((tmp_path / "dump/full-dump.json").read_text())["files"]
        assert hashes.call_count == len(inventory)
        assert parsed.call_count == sum(name.endswith(".ovpack") for name in inventory)
        assert replay_order == ["acct", "default", "second"]
        for account in ("acct", "second"):
            state = await target_manager.export_account_state(account)
            assert state["users"]["reader"]["role"] == "user"
            assert state["users"]["reader"]["frozen_files"] == (
                "viking://user/reader/memory/policy.md",
            )
            assert state["groups"] == {"team": ["reader"]}
            assert target.config.settings[account] == {
                "memory": {"extraction_enabled": False},
                "acl": {"enabled": False},
            }
            assert (await target.mcp._read_document(target.mcp._registry_path(account)))["servers"][
                "test"
            ]["headers"] == {"x-key": account}
        after = await target_manager.export_account_state("acct")
        assert after["users"]["admin"] == before["users"]["admin"]
        assert "extra" in after["users"]
        assert await target.pack._mount_store.snapshot(context()) == [mount]
        assert await target.pack._mount_store.snapshot(context("second")) == []
        assert {ctx.account_id for ctx in fs.write_contexts} == {"acct", "default", "second"}
        assert fs.written_files.count("viking://resources/README.md") == previous_writes + 3
        # Retry performs the same logical replay without issuing user credentials.
        await target.restore(path, context(), maintenance=True)
        assert await target.pack._mount_store.snapshot(context()) == [mount]
    finally:
        await source_manager.close()
        await target_manager.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["checksum", "bundle checksum", "vector"])
async def test_later_account_preflight_never_mutates_target(tmp_path, failure):
    source, manager = await setup(tmp_path / "source", FakeBackupVikingFS())
    target, target_manager = await setup(tmp_path / "target", target_fs())
    try:
        for account in ("acct", "second"):
            await manager.create_account(account, "admin")
        path = await source.backup(str(tmp_path / "dump"), context(), include_vectors=False)
        before = await target_manager.list_accounts()
        if failure == "checksum":
            part = tmp_path / "dump/accounts/second/data/part-0001.ovpack"
            part.write_bytes(part.read_bytes()[:-1])
            error = InvalidArgumentError
        elif failure == "bundle checksum":
            bundle_path = tmp_path / "dump/accounts/second/data/manifest.json"
            bundle = json.loads(bundle_path.read_text())
            bundle["parts"][0]["sha256"] = "0" * 64
            bundle_path.write_text(json.dumps(bundle))
            inventory_path = tmp_path / "dump/full-dump.json"
            inventory = json.loads(inventory_path.read_text())
            size, digest = sha256_file(str(bundle_path))
            inventory["files"]["accounts/second/data/manifest.json"] = {
                "size": size,
                "sha256": digest,
            }
            inventory_path.write_text(json.dumps(inventory))
            error = InvalidArgumentError
        else:
            runtime = SimpleNamespace(vectordb="fake", dedicated_vectordb=False)
            target.pack._vector_config_resolver = SimpleNamespace(
                resolve=AsyncMock(return_value=runtime),
                resolve_restore=AsyncMock(return_value=runtime),
            )

            async def validate(account_id, settings):
                if account_id == "second":
                    raise FailedPreconditionError("vector mismatch")

            target.pack._vector_store = SimpleNamespace(validate_restore_contract=validate)
            error = FailedPreconditionError
        with pytest.raises(error, match="sha256" if failure == "bundle checksum" else failure):
            await target.restore(path, context(), maintenance=True)
        assert await target_manager.list_accounts() == before
        assert target.config.writes == []
        assert target.pack._viking_fs.written_files == []
    finally:
        await manager.close()
        await target_manager.close()


@pytest.mark.asyncio
async def test_full_dump_root_only_and_failed_dump_cleanup(tmp_path, monkeypatch):
    dump, manager = await setup(tmp_path / "source", FakeBackupVikingFS())
    try:
        with pytest.raises(FailedPreconditionError, match="maintenance=True"):
            await dump.restore(str(tmp_path / "absent"), context())
        assert dump.config.writes == []
        for role in (Role.ADMIN, Role.USER):
            with pytest.raises(PermissionDeniedError, match="ROOT"):
                await dump.backup(str(tmp_path / "dump"), context(role=role))
            with pytest.raises(PermissionDeniedError, match="ROOT"):
                await dump.restore(str(tmp_path / "dump"), context(role=role), maintenance=True)
        await manager.create_account("acct", "admin")
        monkeypatch.setattr(
            dump.pack, "backup_ovpack_bundle", AsyncMock(side_effect=asyncio.CancelledError())
        )
        with pytest.raises(asyncio.CancelledError):
            await dump.backup(str(tmp_path / "dump"), context(), include_vectors=False)
        assert not (tmp_path / "dump").exists()
        assert list(tmp_path.glob(".dump-*")) == []
    finally:
        await manager.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("state", ["existing", "new", "retry", "config_retry"])
async def test_full_dump_empty_config_embedding_contract(tmp_path, monkeypatch, state):
    source, source_manager = await setup(tmp_path / "source", FakeBackupVikingFS())
    target, target_manager = await setup(tmp_path / "target", target_fs())
    monkeypatch.setattr(
        "openviking.storage.ovpack.operations._enqueue_direct_vectorization", AsyncMock()
    )
    try:
        for dump in (source, target):
            dump.config = manager_over_source(MemoryConfigSource())
            await dump.config.initialize()
        await source_manager.create_account("acct", "admin")
        settings = {
            "embedding": {
                "dense": {
                    "model": "saved-model",
                    "dimension": 4,
                    "credentials": [{"provider": "openai", "api_key": "unused"}],
                }
            }
        }
        await source.config.patch_account("acct", settings, creating=True)
        path = await source.backup(str(tmp_path / "dump"), context(), include_vectors=False)
        if state == "existing":
            await target_manager.create_account("acct", "admin")
        elif state == "retry":
            monkeypatch.setattr(
                target_manager,
                "create_restore_account",
                fail_after_write(target_manager.create_restore_account),
            )
            with pytest.raises(OSError, match="after write"):
                await target.restore(path, context(), maintenance=True)
        elif state == "config_retry":
            target.config.add_update_consumer(
                scope=ScopeKind.ACCOUNT,
                sections={"embedding"},
                consumer=fail_after_write(AsyncMock()),
            )
            with pytest.raises(OSError, match="after write"):
                await target.restore(path, context(), maintenance=True)
        if state in {"new", "config_retry"}:
            await target.restore(path, context(), maintenance=True)
            assert (await target.config.get_settings(ConfigScope.account("acct")))[
                "embedding"
            ] == settings["embedding"]
        else:
            assert await target.config.get_settings(ConfigScope.account("acct")) == {}
            with pytest.raises(ConfigPatchError, match="migrate"):
                await target.restore(path, context(), maintenance=True)
            # Both direct publication and vector resolution use the same gate.
            with pytest.raises(ConfigPatchError, match="migrate"):
                await target.config.restore_account_settings("acct", settings)
            with pytest.raises(ConfigPatchError, match="migrate"):
                await AccountVectorConfigResolver(target.config).resolve_restore("acct", settings)
            assert target.pack._viking_fs.written_files == []
            assert await target.config.get_settings(ConfigScope.account("acct")) == {}
    finally:
        await source_manager.close()
        await target_manager.close()


class AclStore(FakeVectorStore):
    vector_dim = 3

    def __init__(self, config, manager, *, source=False):
        super().__init__()
        self.source = source
        self.acl_manager = AclManager(self, config)
        self.acl_manager.set_principal_directory(manager)

    async def filter(self, **kwargs):
        uri = kwargs["filter"].value
        if self.source and uri == "viking://resources/README.md":
            acl = EffectiveAcl(
                AclMode.RESTRICTED,
                DirectAcl((AclEntry("user:reader", AclLevel.READ),)),
                DirectAcl(),
            )
            return [{"uri": uri, "level": 2, **acl.context_fields()}]
        return []

    async def _iter_uri_transfer_scope(self, *args, **kwargs):
        if False:
            yield []

    async def _upsert_many_raw(self, records, **kwargs):
        ids = {record["id"] for record in records}
        self.upserts = [record for record in self.upserts if record["id"] not in ids]
        self.upserts.extend(records)
        return [record["id"] for record in records]

    async def _delete_vector_transfer_ids(self, *args):
        pass


@pytest.mark.asyncio
@pytest.mark.parametrize("phase", ["config", "acl"])
async def test_full_dump_real_config_and_acl_restore(tmp_path, monkeypatch, phase):
    source, source_manager = await setup(tmp_path / "source", FakeBackupVikingFS())
    target, target_manager = await setup(tmp_path / "target", target_fs())
    monkeypatch.setattr(
        "openviking.storage.ovpack.operations._enqueue_direct_vectorization", AsyncMock()
    )
    try:
        for dump, manager in ((source, source_manager), (target, target_manager)):
            dump.config = manager_over_source(MemoryConfigSource())
            await dump.config.initialize()
            dump.pack._vector_store = AclStore(dump.config, manager, source=dump is source)
            runtime = SimpleNamespace(vectordb="fake", dedicated_vectordb=False)
            dump.pack._vector_config_resolver = SimpleNamespace(
                resolve=AsyncMock(return_value=runtime),
                resolve_restore=AsyncMock(return_value=runtime),
            )
            dump.pack._vector_store.validate_restore_contract = AsyncMock()
        await source_manager.create_account("acct", "admin")
        await source_manager.register_user("acct", "reader")
        await source.config.patch_account(
            "acct",
            {
                "memory": {"extraction_enabled": False},
                "acl": {"enabled": True},
                "ttl": {"sessions": 30},
            },
        )
        await target_manager.create_account("acct", "admin")
        await target.config.patch_account("acct", {"ttl": {"sessions": 1, "global": 10}})
        path = await source.backup(str(tmp_path / "dump"), context(), include_vectors=False)
        if phase == "config":
            target.config.add_update_consumer(
                scope=ScopeKind.ACCOUNT,
                sections={"memory"},
                consumer=fail_after_write(AsyncMock()),
            )
        else:
            store = target.pack._vector_store
            monkeypatch.setattr(store, "_upsert_many_raw", fail_after_write(store._upsert_many_raw))
        with pytest.raises(OSError, match="after write"):
            await target.restore(path, context(), maintenance=True)
        if phase == "config":
            assert target.pack._viking_fs.written_files == []
        await target.restore(path, context(), maintenance=True)
        assert await target.config.get_settings(ConfigScope.account("acct")) == {
            "memory": {"extraction_enabled": False},
            "acl": {"enabled": True},
            "ttl": {"sessions": 30},
        }
        assert await target.pack._vector_store.acl_manager.is_enabled("acct")
        records = [
            record
            for record in target.pack._vector_store.upserts
            if record["uri"] == "viking://resources/README.md"
        ]
        assert len(records) == 1 and records[0]["acl_mode"] == "restricted"
        assert DirectAcl.from_context_fields(records[0], "acl_direct").entries == (
            AclEntry("user:reader", AclLevel.READ),
        )
        assert "reader" in (await target_manager.export_account_state("acct"))["users"]
        # An invalid principal in an otherwise checksummed archive is rejected before replay.
        root = tmp_path / "dump"
        relative = "accounts/acct/data/part-0001.ovpack"
        _rewrite_ovpack_manifest(
            root / relative,
            "openviking-backup",
            lambda manifest: next(
                entry for entry in manifest["entries"] if entry["path"] == "resources/README.md"
            )["acl"]["entries"][0].update(principal="user:missing"),
        )
        bundle_relative = "accounts/acct/data/manifest.json"
        bundle = json.loads((root / bundle_relative).read_text())
        size, digest = sha256_file(str(root / relative))
        bundle["parts"][0].update(size=size, sha256=digest)
        (root / bundle_relative).write_text(json.dumps(bundle))
        full = json.loads((root / "full-dump.json").read_text())
        for file in (relative, bundle_relative):
            size, digest = sha256_file(str(root / file))
            full["files"][file] = {"size": size, "sha256": digest}
        (root / "full-dump.json").write_text(json.dumps(full))
        before = await target_manager.export_account_state("acct")
        writes = list(target.pack._viking_fs.written_files)
        with pytest.raises(InvalidArgumentError, match="ACL principal"):
            await target.restore(path, context(), maintenance=True)
        assert await target_manager.export_account_state("acct") == before
        assert target.pack._viking_fs.written_files == writes
    finally:
        await source_manager.close()
        await target_manager.close()


@pytest.mark.asyncio
async def test_full_dump_rejects_missing_live_node(tmp_path):
    dump, manager = await setup(tmp_path / "source", FakeBackupVikingFS())
    try:
        await manager.create_account("acct", "admin")
        mount = LiveContextMountRecord(
            node_uri="viking://resources/missing.md",
            tool_uri="viking://agent/tools/test/tool.json",
            mcp_name="test",
            tool_name="tool",
            user_id=None,
            args_json="{}",
            input_revision="revision-1",
            created_at="2026-12-14T00:00:00Z",
            data=json.dumps({"title": "Missing", "description": None, "timeout_seconds": 10}),
        )
        await dump.pack._mount_store.upsert(mount, context())
        with pytest.raises(FailedPreconditionError, match="node files are missing"):
            await dump.backup(str(tmp_path / "dump"), context(), include_vectors=False)
        assert not (tmp_path / "dump").exists()
    finally:
        await manager.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["local", "http"])
@pytest.mark.parametrize(
    "dimension,distance,sparse,enabled,compatible",
    [
        (None, None, False, False, False),
        (8, "cosine", False, False, False),
        (4, "l2", False, False, False),
        (4, "cosine", False, False, True),
        (4, "cosine", True, False, False),
        (4, "cosine", True, True, True),
    ],
)
async def test_restore_physical_vector_contract(
    monkeypatch, mode, dimension, distance, sparse, enabled, compatible
):
    metadata = (
        None
        if dimension is None
        else {
            "Fields": [{"FieldType": "vector", "Dim": dimension}],
        }
    )
    index = {"VectorIndex": {"Distance": distance, "EnableSparse": enabled}}
    collection = (LocalCollection if mode == "local" else HttpCollection).__new__(
        LocalCollection if mode == "local" else HttpCollection
    )
    if mode == "local":
        collection.meta = SimpleNamespace(get_meta_data=lambda: metadata)
        collection.indexes = SimpleNamespace(
            get=lambda name: SimpleNamespace(get_meta_data=lambda: index)
        )
    else:
        collection.url_prefix = "http://unused/"
        collection.collection_name = "context"
        collection.project_name = "test"
        monkeypatch.setattr(
            "openviking.storage.vectordb.collection.http_collection.requests.get",
            lambda url, **kwargs: SimpleNamespace(
                status_code=200,
                text=json.dumps({"data": index if "IndexName" in kwargs["params"] else metadata}),
            ),
        )
    config = VectorDBBackendConfig(dimension=4, distance_metric="cosine")
    backend = _SingleAccountBackend(
        config,
        "acct",
        shared_adapter=SimpleNamespace(
            mode=mode, get_collection=lambda: Collection(collection), collection_exists=lambda: True
        ),
    )
    manager = SimpleNamespace(get_account_backend=AsyncMock(return_value=backend))
    settings = SimpleNamespace(
        vectordb=config,
        embedding=SimpleNamespace(hybrid=None, sparse=object() if sparse else None),
    )
    if compatible:
        await VikingVectorIndexBackend.validate_restore_contract(manager, "acct", settings)
    else:
        with pytest.raises(FailedPreconditionError):
            await VikingVectorIndexBackend.validate_restore_contract(manager, "acct", settings)
