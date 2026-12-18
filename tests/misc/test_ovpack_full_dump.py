# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Full dump contracts with real account/config/MCP providers and OVPack IO."""

import asyncio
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
from openviking.service.mcp.service import MCPService
from openviking.service.pack.service import PackService
from openviking.storage.acl import AclEntry, AclLevel, AclManager, AclMode, DirectAcl, EffectiveAcl
from openviking.storage.live_context_mount_store import (
    LiveContextMountRecord,
    LiveContextMountStore,
)
from openviking.storage.ovpack import operations
from openviking.storage.ovpack.format import sha256_file
from openviking.storage.ovpack.full_dump import FullDump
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
def cluster_models(monkeypatch):
    previous = get_openviking_config()
    set_openviking_config(
        OpenVikingConfig.from_dict(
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
    )
    monkeypatch.setattr(operations, "_enqueue_direct_vectorization", AsyncMock())
    try:
        yield
    finally:
        set_openviking_config(previous)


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


@pytest.fixture
async def dumps(tmp_path):
    managers = []

    async def create(name, fs):
        agfs = InMemoryAGFS()
        manager = build_api_key_manager("root-secret", viking_fs=SimpleNamespace(agfs=agfs))
        managers.append(manager)
        await manager.load()
        config = manager_over_source(MemoryConfigSource())
        await config.initialize()
        mounts = LiveContextMountStore(tmp_path / name / "mounts.db")
        vectors = AclStore(config, manager, source=isinstance(fs, FakeBackupVikingFS))
        vectors.validate_restore_contract = AsyncMock()
        runtime = SimpleNamespace(vectordb="fake", dedicated_vectordb=False)
        resolver = SimpleNamespace(
            resolve=AsyncMock(return_value=runtime), resolve_restore=AsyncMock(return_value=runtime)
        )
        pack = PackService(fs, vectors, resolver, mount_store=mounts)
        pack.set_account_manager(manager)
        return FullDump(pack, config, MCPService(SimpleNamespace(_agfs=agfs), mounts)), manager

    try:
        yield create
    finally:
        for manager in managers:
            await manager.close()


def context(account="acct", role=Role.ROOT):
    return RequestContext(UserIdentifier(account, "admin"), role)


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


def mount_record(node="viking://resources/README.md"):
    return LiveContextMountRecord(
        node_uri=node,
        tool_uri="viking://agent/tools/test/tool.json",
        mcp_name="test",
        tool_name="tool",
        user_id=None,
        args_json="{}",
        input_revision="revision-1",
        created_at="2026-12-14T00:00:00Z",
        data=json.dumps({"title": "Test", "description": None, "timeout_seconds": 10}),
    )


def refresh_inventory(root, *files):
    full = json.loads((root / "full-dump.json").read_text())
    for relative in files:
        size, digest = sha256_file(str(root / relative))
        full["files"][relative] = {"size": size, "sha256": digest}
    (root / "full-dump.json").write_text(json.dumps(full))


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "phase", [None, "identity", "config", "content", "acl", "mount", "mcp", "frozen"]
)
async def test_full_dump_roundtrip(tmp_path, monkeypatch, dumps, phase):
    source, source_manager = await dumps("source", FakeBackupVikingFS())
    source.pack._viking_fs.binary_files["viking://resources/README.md"] = b"x" * 4096
    fs = target_fs()
    target, target_manager = await dumps("target", fs)
    settings = {
        "memory": {"extraction_enabled": False},
        "acl": {"enabled": True},
    }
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
        await source.config.patch_account(account, settings)
        await source.mcp._write_document(
            source.mcp._registry_path(account),
            {
                "version": 1,
                "servers": {"test": {"url": "http://mcp", "headers": {"x-key": account}}},
            },
        )
    mount = mount_record()
    await source.pack._mount_store.upsert(mount, context())
    path = await source.backup(
        str(tmp_path / "dump"), context(), include_vectors=False, max_part_size=2048
    )
    saved = json.loads((tmp_path / "dump/full-dump.json").read_text())
    assert [record["account_id"] for record in saved["accounts"]] == ["acct", "default", "second"]
    # Identities live in the manifest; each account directory holds only its data bundle.
    assert {name.split("/")[2] for name in saved["files"]} == {"data"}
    assert saved["accounts"][0]["account"]["groups"] == [
        {"group_id": "team", "members": ["reader"]}
    ]
    assert "root-secret" not in json.dumps(saved)
    assert (
        json.loads((tmp_path / "dump/accounts/acct/data/manifest.json").read_text())["total_parts"]
        > 1
    )
    await target_manager.create_account("acct", "admin")
    await target_manager.register_user("acct", "extra")
    before = await target_manager.export_account_state("acct")

    # Check provider ordering while retaining the real multipart application.
    apply = target.pack.restore_full_dump_bundle
    replay_order = []

    async def restore_data(bundle, prepared, ctx, **kwargs):
        if ctx.account_id != "default":
            state = await target_manager.export_account_state(ctx.account_id)
            assert state["groups"]["team"] == ["reader"]
            assert await target.config.get_settings(ConfigScope.account(ctx.account_id)) == settings
        replay_order.append(ctx.account_id)
        return await apply(bundle, prepared, ctx, **kwargs)

    frozen = target_manager.set_frozen_files

    async def restore_frozen(account, changes, **kwargs):
        assert any(ctx.account_id == account for ctx in fs.write_contexts)
        assert (
            "test"
            in (await target.mcp._read_document(target.mcp._registry_path(account)))["servers"]
        )
        return await frozen(account, changes, **kwargs)

    monkeypatch.setattr(target.pack, "restore_full_dump_bundle", restore_data)
    monkeypatch.setattr(target_manager, "set_frozen_files", restore_frozen)
    if phase:
        if phase == "config":
            target.config.add_update_consumer(
                scope=ScopeKind.ACCOUNT, sections={"memory"}, consumer=fail_after_write(AsyncMock())
            )
        else:
            provider, method = {
                "identity": (target_manager, "create_groups"),
                "content": (fs, "write_file_bytes"),
                "acl": (target.pack._vector_store, "_upsert_many_raw"),
                "mount": (target.pack._mount_store, "restore_snapshot"),
                "mcp": (target.mcp, "_write_document"),
                "frozen": (target_manager, "set_frozen_files"),
            }[phase]
            monkeypatch.setattr(provider, method, fail_after_write(getattr(provider, method)))
        with pytest.raises(OSError, match="after write"):
            await target.restore(path, context(), maintenance=True)
        assert await target.config.get_settings(ConfigScope.account("second")) == {}
        if phase == "config":
            assert fs.written_files == []
        replay_order.clear()

    hashes, parsed = Mock(wraps=sha256_file), Mock(wraps=operations.read_manifest)
    monkeypatch.setattr("openviking.storage.ovpack.full_dump.sha256_file", hashes)
    monkeypatch.setattr(operations, "sha256_file", hashes)
    monkeypatch.setattr(operations, "read_manifest", parsed)
    previous_writes = fs.written_files.count("viking://resources/README.md")
    assert await target.restore(path, context(), maintenance=True) == path
    assert hashes.call_count == len(saved["files"])
    assert parsed.call_count == sum(name.endswith(".ovpack") for name in saved["files"])
    assert replay_order == ["acct", "default", "second"]
    for account in ("acct", "second"):
        state = await target_manager.export_account_state(account)
        assert state["users"]["reader"]["role"] == "user"
        assert state["users"]["reader"]["frozen_files"] == (
            "viking://user/reader/memory/policy.md",
        )
        assert state["groups"] == {"team": ["reader"]}
        assert await target.config.get_settings(ConfigScope.account(account)) == settings
        assert await target.pack._vector_store.acl_manager.is_enabled(account)
        records = [
            r
            for r in target.pack._vector_store.upserts
            if r["account_id"] == account and r["uri"] == "viking://resources/README.md"
        ]
        assert len(records) == 1 and records[0]["acl_mode"] == "restricted"
        assert DirectAcl.from_context_fields(records[0], "acl_direct").entries == (
            AclEntry("user:reader", AclLevel.READ),
        )
        assert (await target.mcp._read_document(target.mcp._registry_path(account)))["servers"][
            "test"
        ]["headers"] == {"x-key": account}
    after = await target_manager.export_account_state("acct")
    assert after["users"]["admin"] == before["users"]["admin"] and "extra" in after["users"]
    assert await target.pack._mount_store.snapshot(context()) == [mount]
    assert await target.pack._mount_store.snapshot(context("second")) == []
    assert {ctx.account_id for ctx in fs.write_contexts} == {"acct", "default", "second"}
    assert fs.written_files.count("viking://resources/README.md") == previous_writes + 3
    if phase is None:
        uploads = tmp_path / "uploads"
        uploads.mkdir()
        manifest_upload = uploads / "upload-0.json"
        manifest_upload.write_bytes((tmp_path / "dump/full-dump.json").read_bytes())
        file_paths = {}
        for index, name in enumerate(saved["files"], 1):
            local_path = uploads / f"upload-{index}"
            local_path.write_bytes((tmp_path / "dump" / name).read_bytes())
            file_paths[name] = local_path
        assert await target.restore(
            str(manifest_upload), context(), maintenance=True, file_paths=file_paths
        ) == str(manifest_upload)
        assert await target.pack._mount_store.snapshot(context()) == [mount]


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["checksum", "bundle checksum", "identity", "vector", "acl"])
async def test_later_account_preflight_never_mutates_target(tmp_path, dumps, failure):
    source, manager = await dumps("source", FakeBackupVikingFS())
    target, target_manager = await dumps("target", target_fs())
    for account in ("acct", "second"):
        await manager.create_account(account, "admin")
        await manager.register_user(account, "reader")
        await source.config.patch_account(account, {"acl": {"enabled": True}})
    root = tmp_path / "dump"
    path = await source.backup(str(root), context(), include_vectors=False)
    before = await target_manager.list_accounts()
    relative, bundle_relative = (
        "accounts/second/data/part-0001.ovpack",
        "accounts/second/data/manifest.json",
    )
    error, match = InvalidArgumentError, failure
    if failure == "checksum":
        (root / relative).write_bytes((root / relative).read_bytes()[:-1])
    elif failure == "identity":
        manifest = root / "full-dump.json"
        full = json.loads(manifest.read_text())
        full["accounts"][1]["account"]["account_id"] = "other"
        manifest.write_text(json.dumps(full))
        match = "identity mismatch"
    elif failure in {"acl", "bundle checksum"}:
        bundle = json.loads((root / bundle_relative).read_text())
        if failure == "acl":
            _rewrite_ovpack_manifest(
                root / relative,
                "openviking-backup",
                lambda manifest: next(
                    entry for entry in manifest["entries"] if entry["path"] == "resources/README.md"
                )["acl"]["entries"][0].update(principal="user:missing"),
            )
            size, digest = sha256_file(str(root / relative))
            bundle["parts"][0].update(size=size, sha256=digest)
            match = "ACL principal"
        else:
            bundle["parts"][0]["sha256"] = "0" * 64
            match = "sha256"
        (root / bundle_relative).write_text(json.dumps(bundle))
        refresh_inventory(root, relative, bundle_relative)
    else:

        async def validate(account_id, settings):
            if account_id == "second":
                raise FailedPreconditionError("vector mismatch")

        target.pack._vector_store.validate_restore_contract = validate
        error = FailedPreconditionError
    publish = AsyncMock(wraps=target.config.restore_account_settings)
    target.config.restore_account_settings = publish
    with pytest.raises(error, match=match):
        await target.restore(path, context(), maintenance=True)
    assert await target_manager.list_accounts() == before
    publish.assert_not_awaited()
    assert target.pack._viking_fs.written_files == []


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["cancel", "missing node"])
async def test_full_dump_permissions_and_failed_backup_cleanup(
    tmp_path, monkeypatch, dumps, failure
):
    dump, manager = await dumps("source", FakeBackupVikingFS())
    # Permissions are independent of the cleanup failure; check them once.
    if failure == "cancel":
        with pytest.raises(FailedPreconditionError, match="maintenance=True"):
            await dump.restore(str(tmp_path / "absent"), context())
        for role in (Role.ADMIN, Role.USER):
            with pytest.raises(PermissionDeniedError, match="ROOT"):
                await dump.backup(str(tmp_path / "dump"), context(role=role))
            with pytest.raises(PermissionDeniedError, match="ROOT"):
                await dump.restore(str(tmp_path / "dump"), context(role=role), maintenance=True)
    await manager.create_account("acct", "admin")
    if failure == "cancel":
        monkeypatch.setattr(
            dump.pack, "backup_ovpack_bundle", AsyncMock(side_effect=asyncio.CancelledError())
        )
        error, match = asyncio.CancelledError, None
    else:
        await dump.pack._mount_store.upsert(
            mount_record("viking://resources/missing.md"), context()
        )
        error, match = FailedPreconditionError, "node files are missing"
    with pytest.raises(error, match=match):
        await dump.backup(str(tmp_path / "dump"), context(), include_vectors=False)
    assert not (tmp_path / "dump").exists()
    assert list(tmp_path.glob(".dump-*")) == []


@pytest.mark.asyncio
@pytest.mark.parametrize("state", ["existing", "new", "retry", "config_retry"])
async def test_full_dump_empty_config_embedding_contract(tmp_path, monkeypatch, dumps, state):
    source, source_manager = await dumps("source", FakeBackupVikingFS())
    target, target_manager = await dumps("target", target_fs())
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
            scope=ScopeKind.ACCOUNT, sections={"embedding"}, consumer=fail_after_write(AsyncMock())
        )
        with pytest.raises(OSError, match="after write"):
            await target.restore(path, context(), maintenance=True)
    if state in {"new", "config_retry"}:
        await target.restore(path, context(), maintenance=True)
        assert (await target.config.get_settings(ConfigScope.account("acct")))[
            "embedding"
        ] == settings["embedding"]
    else:
        with pytest.raises(ConfigPatchError, match="migrate"):
            await target.restore(path, context(), maintenance=True)
        with pytest.raises(ConfigPatchError, match="migrate"):
            await target.config.restore_account_settings("acct", settings)
        with pytest.raises(ConfigPatchError, match="migrate"):
            await AccountVectorConfigResolver(target.config).resolve_restore("acct", settings)
        assert target.pack._viking_fs.written_files == []
        assert await target.config.get_settings(ConfigScope.account("acct")) == {}
