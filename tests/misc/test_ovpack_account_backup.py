# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Account OVPack portability, authorization, batching, and HTTP/task contracts."""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
import pytest_asyncio

from openviking.server.identity import RequestContext, Role
from openviking.server.store_assembly import build_api_key_manager
from openviking.service.pack_service import PackService
from openviking.storage.ovpack.accounts import (
    AccountRestore,
    read_account_snapshot,
)
from openviking_cli.exceptions import (
    FailedPreconditionError,
    InvalidArgumentError,
)
from openviking_cli.session.user_id import UserIdentifier
from tests.server.account_store_fakes import InMemoryAGFS
from tests.storage import test_transfer_merge_binding as transfer_fixtures

binding_fs = transfer_fixtures.binding_fs
indexed_fs = transfer_fixtures.indexed_fs
MANIFEST = "openviking-backup/_ovpack/manifest.json"


def context(account="default", user="operator", role=Role.ADMIN):
    return RequestContext(user=UserIdentifier(account, user), role=role)


@pytest.fixture
def registry_fs():
    return SimpleNamespace(agfs=InMemoryAGFS())


@pytest_asyncio.fixture
async def manager(registry_fs):
    mgr = build_api_key_manager(root_key="root-secret", viking_fs=registry_fs)
    await mgr.load()
    await mgr.register_user("default", "operator", Role.ADMIN)
    yield mgr
    await mgr.close()


async def seed_registry(mgr):
    await mgr.register_user("default", "userA", Role.ADMIN)
    await mgr.register_user("default", "reader", Role.USER)
    await mgr.create_group("default", "team")
    await mgr.add_group_members("default", "team", ["userA", "reader"])
    await mgr.create_group("default", "empty")
    await mgr.set_frozen_file("default", "reader", "settings/locked.md", True)


def pack_service(fs, mgr, backend=None):
    service = PackService(fs, vector_store=backend)
    service.set_account_manager(mgr)
    return service


async def account_archive(service, directory, bundle=False):
    if bundle:
        await service.backup_ovpack_bundle(
            context(), backup_type="account", max_part_size=101, output_dir=str(directory)
        )
        return str(directory / "manifest.json")
    return await service.backup_ovpack(
        str(directory / "account.ovpack"), context(), backup_type="account"
    )


@pytest.mark.parametrize(
    "content",
    [
        b"",
        b'{"kind":"wrong"}\n',
        b"\xff",
        b'{"kind":"openviking.account","version":1,"account_id":"acme"}\n{"type":"user"',
    ],
)
def test_invalid_jsonl(content, tmp_path):
    path = tmp_path / "bad.jsonl"
    path.write_bytes(content)
    with pytest.raises(InvalidArgumentError):
        read_account_snapshot(str(path))


@pytest.mark.asyncio
async def test_preflight_blocks_all_admin_demotions_before_any_batch(manager, monkeypatch):
    await manager.restore_batch(
        "default",
        "create_user",
        [{"user_id": f"admin{i:03}", "role": "admin"} for i in range(100)],
    )
    before = (await manager.export_account_state("default"))["users"]
    snapshot = {
        "version": 1,
        "account_id": "source",
        "users": [{"user_id": user_id, "role": "user", "frozen_files": []} for user_id in before],
        "groups": [],
    }
    write = AsyncMock(wraps=manager.restore_batch)
    before_write = AsyncMock()
    monkeypatch.setattr(manager, "restore_batch", write)
    with pytest.raises(FailedPreconditionError, match="last active account admin"):
        await AccountRestore(
            manager, context(role=Role.ROOT), snapshot, before_write=before_write
        ).restore_identities()
    write.assert_not_awaited()
    before_write.assert_not_awaited()
    assert (await manager.export_account_state("default"))["users"] == before


@pytest.mark.asyncio
async def test_preflight_does_not_count_an_admin_pending_deletion(manager):
    await manager.register_user("default", "pending-admin", Role.ADMIN)
    await manager.begin_deletion(
        "default",
        "pending-admin",
        task_id="delete",
        owner_account_id="default",
        owner_user_id="operator",
    )
    before = (await manager.export_account_state("default"))["users"]
    snapshot = {
        "version": 1,
        "account_id": "source",
        "groups": [],
        "users": [{"user_id": "operator", "role": "user", "frozen_files": []}],
    }
    before_write = AsyncMock()
    with pytest.raises(FailedPreconditionError, match="last active account admin"):
        await AccountRestore(
            manager, context(role=Role.ROOT), snapshot, before_write=before_write
        ).restore_identities()
    before_write.assert_not_awaited()
    assert (await manager.export_account_state("default"))["users"] == before


@pytest.mark.asyncio
async def test_preflight_rejects_long_new_user_before_creating_prior_batches(manager, monkeypatch):
    before = (await manager.export_account_state("default"))["users"]
    snapshot = {
        "version": 1,
        "account_id": "source",
        "users": [
            *[{"user_id": f"u{i:03}", "role": "user", "frozen_files": []} for i in range(101)],
            {"user_id": "z" * 65, "role": "user", "frozen_files": []},
        ],
        "groups": [],
    }
    write, before_write = AsyncMock(wraps=manager.restore_batch), AsyncMock()
    monkeypatch.setattr(manager, "restore_batch", write)
    with pytest.raises(InvalidArgumentError, match="64 characters"):
        await AccountRestore(
            manager, context(), snapshot, before_write=before_write
        ).restore_identities()
    write.assert_not_awaited()
    before_write.assert_not_awaited()
    assert (await manager.export_account_state("default"))["users"] == before
    snapshot["users"] = [{"user_id": "z" * 64, "role": "user", "frozen_files": []}]
    await AccountRestore(manager, context(), snapshot).restore_identities()
    assert "z" * 64 in (await manager.export_account_state("default"))["users"]
