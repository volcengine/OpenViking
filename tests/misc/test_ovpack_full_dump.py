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
from openviking.config.scope import ConfigScope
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
from openviking_cli.exceptions import (
    FailedPreconditionError,
    InvalidArgumentError,
    PermissionDeniedError,
)
from openviking_cli.session.user_id import UserIdentifier
from tests.misc.test_ovpack_import_policy import (
    FakeBackupVikingFS,
    FakeVectorStore,
    FakeVikingFS,
    _rewrite_ovpack_manifest,
)
from tests.server.account_store_fakes import InMemoryAGFS


class Config:
    def __init__(self):
        self.settings = {}
        self.writes = []

    async def get_settings(self, scope):
        return copy.deepcopy(self.settings.get(scope.key, {}))

    def _validate_restore_settings(self, settings):
        if not isinstance(settings, dict):
            raise InvalidArgumentError("settings")

    async def _restore_account_settings(self, account, patch):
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
        assert await target.restore(path, context()) == path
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
        await target.restore(path, context())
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
            await target.restore(path, context())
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
                await dump.restore(str(tmp_path / "dump"), context(role=role))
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
        self.upserts.extend(records)
        return [record["id"] for record in records]

    async def _delete_vector_transfer_ids(self, *args):
        pass


@pytest.mark.asyncio
async def test_full_dump_real_config_and_acl_restore(tmp_path, monkeypatch):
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
        await target.restore(path, context())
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
            await target.restore(path, context())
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
