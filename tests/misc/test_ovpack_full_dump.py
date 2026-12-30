# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Full dump contracts with real account/config/MCP providers and OVPack IO."""

import asyncio
import json
import zipfile
from dataclasses import asdict, replace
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
    SQLiteLiveContextMountStore,
)
from openviking.storage.ovpack import operations
from openviking.storage.ovpack.backup_files import (
    LIVE_CONTEXT_PATH,
    MCP_REGISTRY_PATH,
    read_backup_files,
)
from openviking.storage.ovpack.format import sha256_file
from openviking.storage.ovpack.full_dump import FullDump
from openviking.storage.ovpack.live_context import parse_mounts
from openviking.storage.vector_ids import vector_record_id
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
    _rewrite_backup_file,
    _rewrite_ovpack_manifest,
    fresh_restore_target,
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

    def _fixture_records(self, account_id: str) -> dict[str, dict[str, object]]:
        if not self.source:
            return {}
        uri = "viking://resources/README.md"
        record_id = vector_record_id(account_id, uri, 2)
        acl = EffectiveAcl(
            AclMode.RESTRICTED,
            DirectAcl((AclEntry("user:reader", AclLevel.READ),)),
            DirectAcl(),
        )
        return {record_id: {"id": record_id, "uri": uri, "level": 2, **acl.context_fields()}}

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
        mounts = SQLiteLiveContextMountStore(tmp_path / name / "mounts.db")
        vectors = AclStore(config, manager, source=isinstance(fs, FakeBackupVikingFS))
        vectors.validate_restore_contract = AsyncMock()
        runtime = SimpleNamespace(vectordb="fake", dedicated_vectordb=False)
        resolver = SimpleNamespace(
            resolve=AsyncMock(return_value=runtime), resolve_restore=AsyncMock(return_value=runtime)
        )
        pack = PackService(fs, vectors, resolver, mount_store=mounts)
        pack.set_account_manager(manager)
        mcp = MCPService(SimpleNamespace(_agfs=agfs), mounts)
        pack.set_dependencies(fs, vectors, resolver, mcp)
        return FullDump(pack, config, mcp), manager

    try:
        yield create
    finally:
        for manager in managers:
            await manager.close()


def context(account="acct", role=Role.ROOT):
    return RequestContext(UserIdentifier(account, "admin"), role)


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
    fs = fresh_restore_target()
    target, target_manager = await dumps("target", fs)
    settings = {"memory": {"extraction_enabled": False}, "acl": {"enabled": True}}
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
                "servers": {
                    "test": {"name": "test", "url": "http://mcp", "headers": {"x-key": account}}
                },
            },
        )
        await source.mcp._write_document(
            source.mcp._registry_path(account, "reader"),
            {"version": 1, "servers": {"private": {"name": "private", "url": "http://private"}}},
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
    assert saved["version"] == 3
    assert all("mcps" not in record for record in saved["accounts"])
    with zipfile.ZipFile(tmp_path / "dump/accounts/acct/data/part-0001.ovpack") as zf:
        part = json.loads(zf.read("openviking-backup/_ovpack/manifest.json"))
        metadata = read_backup_files(zf, "openviking-backup", part)
        assert set(metadata) == {LIVE_CONTEXT_PATH, MCP_REGISTRY_PATH}
        assert parse_mounts(metadata[LIVE_CONTEXT_PATH]) == [mount]
        assert set(json.loads(metadata[MCP_REGISTRY_PATH])) == {"agent", "user/reader"}
        assert all("live_context_mount" not in entry for entry in part["entries"])
    assert (
        json.loads((tmp_path / "dump/accounts/acct/data/manifest.json").read_text())["total_parts"]
        > 1
    )
    await target_manager.create_account("acct", "admin")
    await target_manager.register_user("acct", "extra")
    extra_registry = {
        "version": 1,
        "servers": {"extra": {"name": "extra", "url": "http://extra"}},
    }
    for user in ("extra", "admin"):
        await target.mcp._write_document(target.mcp._registry_path("acct", user), extra_registry)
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
        with pytest.raises((OSError, RuntimeError), match="after write"):
            await target.restore(path, context(), maintenance=True)
        assert await target.config.get_settings(ConfigScope.account("second")) == {}
        if phase == "config":
            assert fs.written_files == []
        replay_order.clear()

    file_paths = None
    if phase is None:
        manifest_upload = tmp_path / "upload-manifest.json"
        manifest_upload.write_bytes((tmp_path / "dump/full-dump.json").read_bytes())
        file_paths = {name: tmp_path / f"upload-{i}" for i, name in enumerate(saved["files"])}
        for name, local_path in file_paths.items():
            local_path.write_bytes((tmp_path / "dump" / name).read_bytes())
        path = str(manifest_upload)

    hashes, parsed = Mock(wraps=sha256_file), Mock(wraps=operations.read_manifest)
    monkeypatch.setattr("openviking.storage.ovpack.full_dump.sha256_file", hashes)
    monkeypatch.setattr(operations, "sha256_file", hashes)
    monkeypatch.setattr(operations, "read_manifest", parsed)
    previous_writes = fs.written_files.count("viking://resources/README.md")
    assert await target.restore(path, context(), maintenance=True, file_paths=file_paths) == path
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
    assert (
        await target.mcp._read_document(target.mcp._registry_path("acct", "extra"))
        == extra_registry
    )
    assert not (await target.mcp._read_document(target.mcp._registry_path("acct", "admin")))[
        "servers"
    ]
    assert (
        "private"
        in (await target.mcp._read_document(target.mcp._registry_path("acct", "reader")))["servers"]
    )
    assert await target.pack._mount_store.snapshot(context()) == [mount]
    assert await target.pack._mount_store.snapshot(context("second")) == []
    assert {ctx.account_id for ctx in fs.write_contexts} == {"acct", "default", "second"}
    assert fs.written_files.count("viking://resources/README.md") == previous_writes + 3


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "failure",
    [
        "checksum",
        "bundle checksum",
        "identity",
        "vector",
        "acl",
        "mcp",
        "mount",
        "node path",
        "registry",
        "inline",
        "missing metadata",
        "version",
    ],
)
async def test_later_account_preflight_never_mutates_target(tmp_path, dumps, failure):
    source, manager = await dumps("source", FakeBackupVikingFS())
    target, target_manager = await dumps("target", fresh_restore_target())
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
    elif failure == "version":
        manifest = root / "full-dump.json"
        full = json.loads(manifest.read_text())
        full["version"] = 2
        manifest.write_text(json.dumps(full))
        match = "Unsupported full dump version"
    elif failure in {"mcp", "mount", "node path", "registry", "inline", "missing metadata"}:
        if failure == "mcp":
            _rewrite_backup_file(
                root / relative, MCP_REGISTRY_PATH, b'{"user/missing":{"version":1,"servers":{}}}'
            )
            match = "Unknown MCP registry owner"
        elif failure == "mount":
            _rewrite_backup_file(root / relative, LIVE_CONTEXT_PATH, b"invalid\n")
            match = "live_context_nodes.jsonl"
        elif failure == "node path":
            raw = json.dumps(asdict(mount_record("viking://user/former/../node.md"))).encode()
            _rewrite_backup_file(root / relative, LIVE_CONTEXT_PATH, raw)
            match = "unsafe ovpack path"
        elif failure == "registry":
            _rewrite_backup_file(
                root / relative,
                MCP_REGISTRY_PATH,
                b'{"agent":{"version":1,"servers":{"bad":{"url":"http://mcp"}}}}',
            )
            match = "bad.name"
        elif failure == "inline":
            _rewrite_ovpack_manifest(
                root / relative,
                "openviking-backup",
                lambda manifest: next(
                    entry for entry in manifest["entries"] if entry["kind"] == "file"
                ).update(live_context_mount=asdict(mount_record())),
            )
            match = "Unsupported inline live context metadata"
        else:
            _rewrite_backup_file(root / relative, MCP_REGISTRY_PATH, None)
            _rewrite_backup_file(root / relative, LIVE_CONTEXT_PATH, None)
            match = "backup metadata files"
        bundle = json.loads((root / bundle_relative).read_text())
        size, digest = sha256_file(str(root / relative))
        bundle["parts"][0].update(size=size, sha256=digest)
        (root / bundle_relative).write_text(json.dumps(bundle))
        refresh_inventory(root, relative, bundle_relative)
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
    before_write = AsyncMock()
    with pytest.raises(error, match=match):
        await target.restore(path, context(), maintenance=True, before_write=before_write)
    before_write.assert_not_awaited()
    assert await target_manager.list_accounts() == before
    publish.assert_not_awaited()
    assert target.pack._viking_fs.written_files == []


@pytest.mark.asyncio
async def test_full_dump_permissions_and_failed_backup_cleanup(tmp_path, monkeypatch, dumps):
    dump, manager = await dumps("source", FakeBackupVikingFS())
    await manager.create_account("acct", "admin")
    with pytest.raises(FailedPreconditionError, match="maintenance=True"):
        await dump.restore(str(tmp_path / "absent"), context())
    for role in (Role.ADMIN, Role.USER):
        with pytest.raises(PermissionDeniedError, match="ROOT"):
            await dump.backup(str(tmp_path / "dump"), context(role=role))
        with pytest.raises(PermissionDeniedError, match="ROOT"):
            await dump.restore(str(tmp_path / "dump"), context(role=role), maintenance=True)
    monkeypatch.setattr(
        dump.pack, "backup_ovpack_bundle", AsyncMock(side_effect=asyncio.CancelledError())
    )
    with pytest.raises(asyncio.CancelledError):
        await dump.backup(str(tmp_path / "dump"), context(), include_vectors=False)
    assert not (tmp_path / "dump").exists()
    assert list(tmp_path.glob(".dump-*")) == []


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["single", "bundle", "full"])
@pytest.mark.parametrize("deleted_user", [False, True])
async def test_backup_preserves_orphaned_mounts(tmp_path, dumps, mode, deleted_user):
    source, manager = await dumps("source", FakeBackupVikingFS())
    target, target_manager = await dumps("target", fresh_restore_target())
    await manager.create_account("acct", "admin")
    orphan = mount_record("viking://resources/missing.md")
    if deleted_user:
        # Reproduce a legacy account whose removed member left a private mount behind.
        orphan = replace(
            orphan,
            node_uri="viking://user/former/memory/missing.md",
            tool_uri="viking://user/former/tools/test/tool.json",
            user_id="former",
        )
        await source.mcp._write_document(
            source.mcp._registry_path("acct", "former"),
            {"version": 1, "servers": {"test": {"name": "test", "url": "http://mcp"}}},
        )
    await source.pack._mount_store.upsert(orphan, context())
    if mode == "full":
        path = await source.backup(str(tmp_path / "dump"), context(), include_vectors=False)
        await target.restore(path, context(), maintenance=True)
    else:
        await target_manager.create_account("acct", "admin")
        admin = context(role=Role.ADMIN)
        if mode == "single":
            path = await source.pack.backup_ovpack(str(tmp_path / "dump.ovpack"), admin)
            await target.pack.restore_ovpack(path, admin, on_conflict="overwrite")
        else:
            path = str(tmp_path / "dump")
            await source.pack.backup_ovpack_bundle(admin, output_dir=path)
            await target.pack.restore_ovpack_bundle(path, admin, on_conflict="overwrite")
    assert await target.pack._mount_store.snapshot(context()) == [orphan]
    assert orphan.node_uri not in target.pack._viking_fs.written_files
    state = await target_manager.export_account_state("acct")
    assert set(state["users"]) == {"admin"}
    assert await target.mcp.snapshot_registries("acct") == {}


@pytest.mark.asyncio
async def test_full_dump_includes_registries_beyond_first_user_page(tmp_path, dumps):
    source, manager = await dumps("source", FakeBackupVikingFS())
    target, _ = await dumps("target", fresh_restore_target())
    await manager.create_account("acct", "admin")
    for index in range(101):
        await manager.register_user("acct", f"user{index:03}")
    registry = {
        "version": 1,
        "servers": {"test": {"name": "test", "url": "http://mcp"}},
    }
    await source.mcp._write_document(source.mcp._registry_path("acct", "user100"), registry)
    path = await source.backup(str(tmp_path / "dump"), context(), include_vectors=False)
    await target.restore(path, context(), maintenance=True)
    assert await target.mcp._read_document(target.mcp._registry_path("acct", "user100")) == registry


@pytest.mark.asyncio
@pytest.mark.parametrize("state", ["existing", "new", "retry", "config_retry"])
async def test_full_dump_empty_config_embedding_contract(tmp_path, monkeypatch, dumps, state):
    source, source_manager = await dumps("source", FakeBackupVikingFS())
    target, target_manager = await dumps("target", fresh_restore_target())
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
    elif state == "config_retry":
        target.config.add_update_consumer(
            scope=ScopeKind.ACCOUNT, sections={"embedding"}, consumer=fail_after_write(AsyncMock())
        )
    if state in {"retry", "config_retry"}:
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
