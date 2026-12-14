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
from openviking.storage.viking_vector_index_backend import VikingVectorIndexBackend
from openviking_cli.exceptions import (
    FailedPreconditionError,
    InvalidArgumentError,
    PermissionDeniedError,
)
from openviking_cli.session.user_id import UserIdentifier
from openviking_cli.utils.config import get_openviking_config, set_openviking_config
from openviking_cli.utils.config.open_viking_config import OpenVikingConfig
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

    async def prepare_account_restore(self, account, settings):
        self.validate_restore_settings(settings)

    async def restore_account_settings(self, account, patch):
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


@pytest.mark.asyncio
@pytest.mark.parametrize("part_size", [None, 2048])
async def test_full_dump_roundtrip(tmp_path, monkeypatch, part_size):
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
            str(tmp_path / "dump"), context(), include_vectors=False, max_part_size=part_size
        )
        saved = json.loads((tmp_path / "dump/full-dump.json").read_text())
        assert [record["account_id"] for record in saved["accounts"]] == [
            "acct",
            "default",
            "second",
        ]
        assert "root-secret" not in (tmp_path / "dump/full-dump.json").read_text()
        if part_size:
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
        original = target.pack.restore_ovpack_bundle

        async def restore_data(source_path, ctx, **kwargs):
            state = await target_manager.export_account_state(ctx.account_id)
            if ctx.account_id != "default":
                assert "reader" in state["users"] and state["groups"]["team"] == ["reader"]
                assert (
                    target.config.settings[ctx.account_id]["memory"]["extraction_enabled"] is False
                )
            replay_order.append(ctx.account_id)
            return await original(source_path, ctx, **kwargs)

        monkeypatch.setattr(target.pack, "restore_ovpack_bundle", restore_data)
        original_frozen = target_manager.set_frozen_files

        async def restore_frozen(account, changes, **kwargs):
            assert any(ctx.account_id == account for ctx in fs.write_contexts)
            assert (
                "test"
                in (await target.mcp._read_document(target.mcp._registry_path(account)))["servers"]
            )
            return await original_frozen(account, changes, **kwargs)

        monkeypatch.setattr(target_manager, "set_frozen_files", restore_frozen)
        assert await target.restore(path, context(), maintenance=True) == path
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
        assert fs.written_files.count("viking://resources/README.md") == 3
        # Retry performs the same logical replay without issuing user credentials.
        await target.restore(path, context(), maintenance=True)
        assert await target.pack._mount_store.snapshot(context()) == [mount]
    finally:
        await source_manager.close()
        await target_manager.close()


@pytest.mark.asyncio
async def test_corrupt_later_account_never_mutates_target(tmp_path):
    source, manager = await setup(tmp_path / "source", FakeBackupVikingFS())
    target, target_manager = await setup(tmp_path / "target", target_fs())
    try:
        for account in ("acct", "second"):
            await manager.create_account(account, "admin")
        path = await source.backup(str(tmp_path / "dump"), context(), include_vectors=False)
        before = await target_manager.list_accounts()
        part = tmp_path / "dump/accounts/second/data/part-0001.ovpack"
        part.write_bytes(part.read_bytes()[:-1])
        with pytest.raises(InvalidArgumentError, match="checksum"):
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
@pytest.mark.parametrize("fail_acl", [False, True])
async def test_full_dump_real_config_and_acl_restore(tmp_path, monkeypatch, fail_acl):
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
        if fail_acl:
            original = target.pack._vector_store._upsert_many_raw
            failed = False

            async def fail_after_acl(records, **kwargs):
                nonlocal failed
                result = await original(records, **kwargs)
                if not failed:
                    failed = True
                    raise OSError("after ACL write")
                return result

            monkeypatch.setattr(target.pack._vector_store, "_upsert_many_raw", fail_after_acl)
            with pytest.raises(OSError, match="after ACL write"):
                await target.restore(path, context(), maintenance=True)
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
async def test_restore_requires_explicit_maintenance(tmp_path):
    dump, manager = await setup(tmp_path, target_fs())
    try:
        with pytest.raises(FailedPreconditionError, match="maintenance=True"):
            await dump.restore(str(tmp_path / "absent"), context())
        assert dump.config.writes == []
    finally:
        await manager.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("phase", ["identity", "config", "content", "mount", "mcp", "frozen"])
async def test_restore_retries_after_phase_write(tmp_path, monkeypatch, phase):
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
        await source_manager.register_user("acct", "reader")
        await source_manager.create_group("acct", "team")
        await source_manager.add_group_members("acct", "team", ["reader"])
        await source_manager.set_frozen_files(
            "acct",
            [FrozenFileChange("reader", "memory/policy.md", True)],
            _policy=_FrozenFilePolicy.RESTORE,
        )
        await source.config.patch_account("acct", {"memory": {"extraction_enabled": False}})
        await source.mcp.restore_registries(
            "acct",
            {
                "agent": {"version": 1, "servers": {"test": {"url": "http://mcp"}}},
                "user/admin": {"version": 1, "servers": {}},
                "user/reader": {"version": 1, "servers": {}},
            },
            ["admin", "reader"],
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
        if phase == "content":
            source.pack._viking_fs.binary_files["viking://resources/README.md"] = b"x" * 4096
        path = await source.backup(
            str(tmp_path / "dump"),
            context(),
            include_vectors=False,
            max_part_size=2048 if phase == "content" else None,
        )
        if phase == "content":
            bundle = json.loads((tmp_path / "dump/accounts/acct/data/manifest.json").read_text())
            assert bundle["total_parts"] > 1
        before = await target_manager.export_account_state("default")
        calls = 0

        async def fail_once(*args, **kwargs):
            nonlocal calls
            result = await original(*args, **kwargs)
            calls += 1
            if calls == 1:
                raise OSError(f"{phase} after write")
            return result

        if phase == "config":

            async def original(event):
                expected = {"acl": {"enabled": False}}
                if event.scope.key == "acct":
                    expected["memory"] = {"extraction_enabled": False}
                assert await target.config.get_settings(event.scope) == expected

            target.config.add_update_consumer(
                scope=ScopeKind.ACCOUNT,
                sections={"memory"},
                consumer=fail_once,
            )
        else:
            provider, method = {
                "identity": (target_manager, "create_groups"),
                "content": (target.pack._viking_fs, "write_file_bytes"),
                "mount": (target.pack._mount_store, "restore_snapshot"),
                "mcp": (target.mcp, "_write_document"),
                "frozen": (target_manager, "set_frozen_files"),
            }[phase]
            original = getattr(provider, method)
            monkeypatch.setattr(provider, method, fail_once)
        with pytest.raises(OSError, match=f"{phase} after write"):
            await target.restore(path, context(), maintenance=True)
        # The first account failed; later account settings/content have not been replayed.
        assert await target_manager.export_account_state("default") == before
        await target.restore(path, context(), maintenance=True)
        # Registry and frozen batches already committed are recomputed and skipped.
        assert calls == 1 if phase in {"identity", "frozen"} else calls > 1
        state = await target_manager.export_account_state("acct")
        assert state["groups"] == {"team": ["reader"]}
        assert state["users"]["reader"]["frozen_files"] == (
            "viking://user/reader/memory/policy.md",
        )
        assert await target.config.get_settings(ConfigScope.account("acct")) == {
            "memory": {"extraction_enabled": False},
            "acl": {"enabled": False},
        }
        assert await target.pack.snapshot_full_dump_mounts(context()) == [mount]
        documents = await target.mcp.snapshot_registries("acct", ["admin", "reader"])
        assert documents["agent"]["servers"] == {"test": {"url": "http://mcp"}}
        assert "viking://resources/README.md" in target.pack._viking_fs.written_files
    finally:
        await source_manager.close()
        await target_manager.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "metadata",
    [
        None,
        {},
        {"VectorIndex": {"Dimension": 8, "Distance": "cosine"}},
        {"VectorIndex": {"Dimension": 4, "Distance": "l2"}},
    ],
)
async def test_restore_rejects_physical_vector_mismatch(metadata):
    backend = SimpleNamespace(get_collection_meta=AsyncMock(return_value=metadata))
    manager = SimpleNamespace(get_account_backend=AsyncMock(return_value=backend))
    settings = SimpleNamespace(
        vectordb=SimpleNamespace(dimension=4, distance_metric="cosine"),
        embedding=SimpleNamespace(hybrid=None, sparse=None),
    )
    with pytest.raises(FailedPreconditionError):
        await VikingVectorIndexBackend.validate_restore_contract(manager, "acct", settings)
    backend.get_collection_meta.assert_awaited_once_with(raise_on_error=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("sparse", [False, True])
async def test_restore_checks_physical_sparse_support(sparse):
    metadata = {
        "Fields": [{"FieldType": "vector", "Dim": 4}],
        "VectorIndex": {"Distance": "cosine"},
    }
    backend = SimpleNamespace(get_collection_meta=AsyncMock(return_value=metadata))
    manager = SimpleNamespace(get_account_backend=AsyncMock(return_value=backend))
    settings = SimpleNamespace(
        vectordb=SimpleNamespace(dimension=4, distance_metric="cosine"),
        embedding=SimpleNamespace(hybrid=None, sparse=object() if sparse else None),
    )
    if sparse:
        with pytest.raises(FailedPreconditionError, match="contract"):
            await VikingVectorIndexBackend.validate_restore_contract(manager, "acct", settings)
        metadata["VectorIndex"]["EnableSparse"] = True
    await VikingVectorIndexBackend.validate_restore_contract(manager, "acct", settings)


@pytest.mark.asyncio
async def test_vector_preflight_all_accounts_before_writes(tmp_path, monkeypatch):
    source, source_manager = await setup(tmp_path / "source", FakeBackupVikingFS())
    target, target_manager = await setup(tmp_path / "target", target_fs())
    try:
        await source_manager.create_account("acct", "admin")
        path = await source.backup(str(tmp_path / "dump"), context(), include_vectors=False)
        runtime = SimpleNamespace(vectordb="fake", dedicated_vectordb=False)
        target.pack._vector_config_resolver = SimpleNamespace(
            resolve=AsyncMock(return_value=runtime),
            resolve_restore=AsyncMock(return_value=runtime),
        )

        async def validate(account_id, settings):
            if account_id == "default":
                raise FailedPreconditionError("physical dimension mismatch")

        target.pack._vector_store = SimpleNamespace(validate_restore_contract=validate)
        before = await target_manager.export_account_state("default")
        with pytest.raises(FailedPreconditionError, match="dimension mismatch"):
            await target.restore(path, context(), maintenance=True)
        assert await target_manager.export_account_state("acct") is None
        assert await target_manager.export_account_state("default") == before
        assert target.config.writes == []
        assert target.pack._viking_fs.written_files == []
    finally:
        await source_manager.close()
        await target_manager.close()
