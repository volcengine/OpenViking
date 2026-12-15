# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""SQLite account persistence, credentials, isolation and concurrency contracts."""

import asyncio
import base64
import hashlib
import sqlite3
import subprocess
import sys
import threading
from types import SimpleNamespace

import pytest

from openviking.server.account_stores.sql_schema import Account
from openviking.server.account_stores.sqlite import SQLiteAccountStore
from openviking.server.auth.plugins.api_key import ApiKeyAuthPlugin
from openviking.server.auth.plugins.trusted import TrustedAuthPlugin
from openviking.server.config import AccountStoreConfig, ServerConfig
from openviking.server.identity import Role
from openviking.server.store_assembly import build_api_key_manager
from openviking_cli.exceptions import (
    AlreadyExistsError,
    FailedPreconditionError,
    InvalidArgumentError,
    UnauthenticatedError,
)


def make_manager(path, service="test", **params):
    return build_api_key_manager(
        "root",
        None,
        service_name=service,
        account_store_provider="sqlite",
        account_store_params={"path": str(path), **params},
    )


@pytest.fixture
async def manager(tmp_path):
    instance = make_manager(tmp_path / "accounts.db")
    await instance.load()
    try:
        yield instance
    finally:
        await instance.close()


def test_sqlite_configuration(tmp_path):
    assert AccountStoreConfig(provider=" SQLITE ").provider == "sqlite"
    with pytest.raises(InvalidArgumentError, match="service_name"):
        build_api_key_manager("root", None, account_store_provider="sqlite")
    store = SQLiteAccountStore(service_name="test", params={"path": tmp_path / "accounts.db"})
    assert store._url.drivername == "sqlite+aiosqlite"
    assert store._encode_credential("acme", "alice", "test-key") == (
        "sha256:v1:" + hashlib.sha256(b"test-key").hexdigest()
    )


async def test_sqlite_registration_preserves_http_provider():
    from openviking.server.account_stores.http import HTTPAccountStore

    config = AccountStoreConfig(
        provider=" HTTP ",
        params={
            "base_url": "https://accounts.example.com",
            "token": "test-token",
            "credential_storage": "encrypted",
            "credential_encryption_key": base64.b64encode(b"x" * 32).decode(),
        },
    )
    instance = build_api_key_manager(
        "root", None, account_store_provider=config.provider, account_store_params=config.params
    )
    try:
        assert isinstance(instance._store, HTTPAccountStore)
    finally:
        await instance.close()


@pytest.mark.parametrize("params", [None, {}])
async def test_default_path_uses_workspace_and_persists(tmp_path, monkeypatch, params):
    workspace = tmp_path / "workspace"
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    monkeypatch.chdir(elsewhere)
    instance = build_api_key_manager(
        "root",
        None,
        service_name="test",
        workspace=workspace,
        account_store_provider="sqlite",
        account_store_params=params,
    )
    assert instance._store._url.database == str(workspace / "_system" / "accounts.db")
    assert params is None or params == {}
    try:
        await instance.load()
        key = await instance.create_account("acme", "admin")
        await instance.close()
        await instance.load()
        assert (await instance.resolve_identity(key)).user_id == "admin"
        assert (workspace / "_system" / "accounts.db").is_file()
        assert not (elsewhere / "_system").exists()
    finally:
        await instance.close()


@pytest.mark.parametrize("path", ["", None, ":memory:"])
def test_default_path_does_not_replace_invalid_explicit_path(tmp_path, path):
    with pytest.raises(InvalidArgumentError, match="persistent database path"):
        build_api_key_manager(
            "root",
            None,
            service_name="test",
            workspace=tmp_path,
            account_store_provider="sqlite",
            account_store_params={"path": path},
        )


def test_explicit_path_overrides_workspace_without_mutating_params(tmp_path):
    params = {"path": str(tmp_path / "custom.db"), "maxsize": 2}
    instance = build_api_key_manager(
        "root",
        None,
        service_name="test",
        workspace=tmp_path / "workspace",
        account_store_provider="sqlite",
        account_store_params=params,
    )
    assert instance._store._url.database == params["path"]
    assert params == {"path": str(tmp_path / "custom.db"), "maxsize": 2}
    with pytest.raises(InvalidArgumentError, match="requires workspace"):
        build_api_key_manager("root", None, service_name="test", account_store_provider="sqlite")


@pytest.mark.parametrize(
    "plugin_class,module,mode",
    [
        (ApiKeyAuthPlugin, "openviking.server.auth.plugins.api_key", "api_key"),
        (TrustedAuthPlugin, "openviking.server.auth.plugins.trusted", "trusted"),
    ],
)
@pytest.mark.parametrize("bootstrap_enabled", [False, True])
@pytest.mark.parametrize("cluster_valid", [False, True])
async def test_auth_initialization_supplies_workspace(
    tmp_path, monkeypatch, plugin_class, module, mode, bootstrap_enabled, cluster_valid
):
    workspace = tmp_path / "workspace"
    cluster_config = SimpleNamespace(storage=SimpleNamespace(workspace=str(workspace)))
    monkeypatch.setattr(f"{module}.get_openviking_config", lambda: cluster_config)
    monkeypatch.setattr(f"{module}.has_valid_cluster_resources", lambda _: cluster_valid)
    config = ServerConfig(
        auth_mode=mode,
        root_api_key="root",
        account_store={"provider": "sqlite", "bootstrap_default_account": bootstrap_enabled},
        trusted_identity_flush_interval_seconds=0,
    )
    app = SimpleNamespace(state=SimpleNamespace(service_name="test"))
    service = SimpleNamespace(viking_fs=SimpleNamespace(acl_manager=None))
    plugin = plugin_class()
    try:
        await plugin.initialize(app, service, config)
        assert app.state.api_key_manager._store._url.database == str(
            workspace / "_system" / "accounts.db"
        )
        assert (workspace / "_system" / "accounts.db").is_file()
        assert config.account_store.params == {}
        default_account = await app.state.api_key_manager.get_account("default")
        assert (default_account is not None) == (bootstrap_enabled and cluster_valid)
    finally:
        await plugin.shutdown()


@pytest.mark.parametrize(
    "params",
    [
        {},
        {"path": ""},
        {"path": ":memory:"},
        {"path": 1},
        {"path": "accounts.db", "busy_timeout_ms": 0},
        {"path": "accounts.db", "busy_timeout_ms": True},
        {"path": "accounts.db", "maxsize": "10"},
        {"path": "accounts.db", "maxsize": -1},
        {"path": "accounts.db", "host": "localhost"},
        {"path": "accounts.db", "credential_storage": "plaintext"},
        {"path": "accounts.db", "credential_storage": "encrypted"},
    ],
)
def test_sqlite_invalid_configuration(params):
    with pytest.raises(InvalidArgumentError):
        SQLiteAccountStore(service_name="test", params=params)


@pytest.mark.parametrize("mode", ["hash", "encrypted"])
async def test_credentials_groups_rotation_and_isolation(tmp_path, mode):
    path = tmp_path / "nested" / "accounts.db"
    params = {
        "credential_storage": mode,
        "credential_encryption_key": base64.b64encode(b"x" * 32).decode(),
    }
    writer, peer, other = (
        make_manager(path, service, **params) for service in ("test", "test", "other")
    )
    try:
        # Bootstrap and table creation must work with independent engines.
        await asyncio.gather(writer.load(), peer.load(), other.load())
        assert [a["account_id"] for a in await peer.list_accounts()] == ["default"]
        admin_key = await writer.create_account("acme", "admin")
        key = await writer.register_user("acme", "alice")
        await other.create_account("acme", "admin")
        with pytest.raises(UnauthenticatedError):
            await other.resolve_identity(key)
        assert (await peer.resolve_identity(admin_key)).role == Role.ADMIN
        await writer.create_group("acme", "engineering")
        await writer.add_group_members("acme", "engineering", ["alice", "alice"])
        assert await peer.get_group_members("acme", "engineering") == ["alice"]
        assert (await peer.resolve_identity(key)).group_ids == ("engineering",)
        await writer.set_role("acme", "alice", "admin")
        assert (await peer.resolve_identity(key)).role == Role.ADMIN
        for hints in ({}, {"account_id_hint": "acme"}, {"user_id_hint": "alice"}):
            assert (await peer._store.get_auth_snapshot(key, **hints))["user_id"] == "alice"
            assert await other._store.get_auth_snapshot(key, **hints) is None
        assert await peer._store.get_auth_snapshot(key, user_id_hint="admin") is None
        assert await peer._store.get_auth_snapshot(key + "tampered") is None
        page = await peer.list_users_page("acme", name_filter="ali*", limit=1)
        assert (page["total"], page["account_total"], page["manager_count"]) == (1, 2, 2)
        assert page["key_count"] == 2
        if mode == "encrypted":
            assert page["users"][0]["api_key"] == key
        else:
            assert "api_key" not in page["users"][0]
        with sqlite3.connect(path) as connection:
            materials = connection.execute(
                "SELECT material FROM ov_accounts_credentials WHERE service_name='test'"
            ).fetchall()
            assert all(key not in value and admin_key not in value for (value,) in materials)
            assert connection.execute("PRAGMA journal_mode").fetchone()[0] == "wal"
        new_key = await writer.regenerate_key("acme", "alice", expected_api_key=key)
        with pytest.raises(UnauthenticatedError):
            await peer.resolve_identity(key)
        with pytest.raises(UnauthenticatedError):
            await writer.regenerate_key("acme", "alice", expected_api_key=key)
        assert (await peer.resolve_identity(new_key)).user_id == "alice"
        await writer.remove_group_members("acme", "engineering", ["alice"])
        assert (await peer.resolve_identity(new_key)).group_ids == ()
        await writer.delete_group("acme", "engineering")
        assert await peer.get_groups("acme") == []
        await writer._store.revoke_active_api_keys("acme", "alice")
        with pytest.raises(UnauthenticatedError):
            await peer.resolve_identity(new_key)
        await peer.close()
        await peer.load()
        assert (await peer.get_user("acme", "alice"))["role"] == "admin"
    finally:
        await asyncio.gather(writer.close(), peer.close(), other.close())


async def test_deletion_fences_frozen_files_and_cascades(manager, tmp_path):
    await manager.create_account("acme", "admin")
    key = await manager.register_user("acme", "alice")
    with pytest.raises(FailedPreconditionError, match="last"):
        await manager.set_role("acme", "admin", "user")
    owner = {"owner_account_id": "acme", "owner_user_id": "admin"}
    with pytest.raises(FailedPreconditionError, match="last"):
        await manager.begin_deletion("acme", "admin", task_id="admin-task", **owner)
    await manager.create_group("acme", "team")
    await manager.add_group_members("acme", "team", ["alice"])
    for index in range(10):
        await manager.set_frozen_file("acme", "alice", f"resources/{index}.md", True)
    with pytest.raises(InvalidArgumentError):
        await manager.set_frozen_file("acme", "alice", "resources/overflow.md", True)
    await manager.set_frozen_file("acme", "alice", "resources/0.md", False)
    assert len(await manager.get_frozen_files("acme", "alice")) == 9
    assert len((await manager.list_frozen_files("acme"))["alice"]) == 9
    assert (await manager.begin_deletion("acme", "alice", task_id="task1", **owner))[1]
    assert not (await manager.begin_deletion("acme", "alice", task_id="ignored", **owner))[1]
    with pytest.raises(UnauthenticatedError):
        await manager.resolve_identity(key)
    with pytest.raises(FailedPreconditionError):
        await manager.set_role("acme", "alice", "admin")
    assert (await manager.get_trusted_auth_snapshot("acme", "alice"))["deletion"][
        "task_id"
    ] == "task1"
    await manager.replace_deletion_task(
        "acme", "alice", expected_task_id="task1", task_id="task2", **owner
    )
    assert not await manager.finish_deletion("acme", "alice", "task1")
    assert await manager.finish_deletion("acme", "alice", "task2")
    assert await manager.get_group_members("acme", "team") == []
    await manager.begin_deletion("acme", None, task_id="account-task", **owner)
    with pytest.raises(FailedPreconditionError):
        await manager.register_user("acme", "bob")
    assert (await manager.iter_deletions())[0][2]["task_id"] == "account-task"
    assert await manager.finish_deletion("acme", None, "account-task")
    with sqlite3.connect(tmp_path / "accounts.db") as connection:
        for table in (
            "ov_accounts_users",
            "ov_accounts_groups",
            "ov_accounts_credentials",
            "ov_accounts_group_members",
        ):
            assert (
                connection.execute(
                    f"SELECT count(*) FROM {table} WHERE service_name='test'"
                ).fetchone()[0]
                == 0
            )


async def test_concurrent_writes_keep_last_admin_and_key_cas(manager, tmp_path):
    peer = make_manager(tmp_path / "accounts.db")
    try:
        await peer.load()
        await manager.create_account("acme", "admin")
        key = await manager.register_user("acme", "alice", role="admin")
        results = await asyncio.gather(
            manager.set_role("acme", "admin", "user"),
            peer.set_role("acme", "alice", "user"),
            return_exceptions=True,
        )
        assert sum(isinstance(result, FailedPreconditionError) for result in results) == 1
        assert (await manager.list_users_page("acme"))["manager_count"] == 1
        results = await asyncio.gather(
            manager.regenerate_key("acme", "alice", expected_api_key=key),
            peer.regenerate_key("acme", "alice", expected_api_key=key),
            return_exceptions=True,
        )
        assert sum(isinstance(result, UnauthenticatedError) for result in results) == 1
        replacement = next(result for result in results if isinstance(result, str))
        assert (await peer.resolve_identity(replacement)).user_id == "alice"
        trusted = await asyncio.gather(
            manager.ensure_trusted_identities({"trusted": {"alice", "bob"}}),
            peer.ensure_trusted_identities({"trusted": {"alice", "bob"}}),
        )
        assert sum(result["created_accounts"] for result in trusted) == 1
        assert sum(result["created_users"] for result in trusted) == 2
        with pytest.raises(AlreadyExistsError):
            await manager.create_account("acme", "extra")
        assert await peer.get_user("acme", "extra") is None
    finally:
        await peer.close()


async def test_read_snapshot_survives_peer_write(manager, tmp_path):
    await manager.create_account("acme", "admin")
    peer = make_manager(tmp_path / "accounts.db")
    entered, release = threading.Event(), threading.Event()
    original = manager._store._account_for_read

    async def hold_snapshot(session, account_id):
        account = await original(session, account_id)
        entered.set()
        assert await asyncio.to_thread(release.wait, 10)
        return account

    manager._store._account_for_read = hold_snapshot
    try:
        await peer.load()
        page_task = asyncio.create_task(manager.list_users_page("acme"))
        assert await asyncio.to_thread(entered.wait, 5)
        await asyncio.wait_for(peer.register_user("acme", "alice"), 5)
        release.set()
        page = await page_task
        assert page["account_total"] == page["total"] == len(page["users"]) == 1
    finally:
        release.set()
        manager._store._account_for_read = original
        await peer.close()


async def test_cancelled_write_rolls_back_before_reuse(manager):
    store = manager._store
    entered = threading.Event()

    async def operation():
        async with store._transaction() as session:
            session.add(Account(service_name="test", account_id="cancelled"))
            await session.flush()
            entered.set()
            await asyncio.Event().wait()

    task = asyncio.create_task(store._sql_runtime.run(operation))
    assert await asyncio.to_thread(entered.wait, 5)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert await manager.get_account("cancelled") is None
    await manager.create_account("survived", "admin")


async def test_schema_version_rejection_cleanup_and_reopen(tmp_path):
    path = tmp_path / "accounts.db"
    instance = make_manager(path)
    await instance.load()
    await instance.close()
    with sqlite3.connect(path) as connection:
        connection.execute("UPDATE ov_account_store_schema SET version=99")
    with pytest.raises(RuntimeError, match="Unsupported SQLite account schema version"):
        await instance.load()
    assert instance._store._engine is None and not instance._store._sql_lease
    with sqlite3.connect(path) as connection:
        connection.execute("UPDATE ov_account_store_schema SET version=1")
    await instance.load()
    await instance.close()


async def test_case_sensitive_pagination_and_credential_history(manager, tmp_path):
    await manager.create_account("acme", "admin")
    for user_id in ("Alice", "alice", "al_ice", "alXice"):
        await manager.register_user("acme", user_id)
    page = await manager.list_users_page("acme", name_filter="Ali*")
    assert [user["user_id"] for user in page["users"]] == ["Alice"]
    for user_id in ("al_ice", "alXice"):
        page = await manager.list_users_page("acme", name_filter=user_id)
        assert [user["user_id"] for user in page["users"]] == [user_id]
    page = await manager.list_users_page("acme", query_filter="ALI")
    assert {user["user_id"] for user in page["users"]} == {"Alice", "alice"}
    old_key = await manager.regenerate_key("acme", "admin")
    for _ in range(12):
        new_key = await manager.regenerate_key("acme", "admin")
    with pytest.raises(UnauthenticatedError):
        await manager.resolve_identity(old_key)
    assert (await manager.resolve_identity(new_key)).role == Role.ADMIN
    with sqlite3.connect(tmp_path / "accounts.db") as connection:
        records = connection.execute(
            "SELECT revoked, revoked_at, active_user_pk FROM ov_accounts_credentials "
            "WHERE user_pk = (SELECT user_pk FROM ov_accounts_users WHERE user_id = 'admin')"
        ).fetchall()
        assert len(records) == 11 and sum(revoked for revoked, _, _ in records) == 10
        assert all(at is not None and active is None for revoked, at, active in records if revoked)
    state = await manager._store.export_account_state("acme")
    assert state["status"] == "active"
    assert set(state["users"]) == {"admin", "Alice", "alice", "al_ice", "alXice"}
    assert await manager._store.export_account_state("missing") is None


async def test_separate_processes_initialize_and_write_same_database(tmp_path):
    script = """
import asyncio, sys
from openviking.server.store_assembly import build_api_key_manager
async def main():
    manager = build_api_key_manager("root", None, service_name="test",
        account_store_provider="sqlite", account_store_params={"path": sys.argv[1]})
    try:
        await manager.load()
        await manager.ensure_trusted_identities({"shared": {sys.argv[2]}})
    finally:
        await manager.close()
asyncio.run(main())
"""
    path = tmp_path / "accounts.db"
    processes = [
        subprocess.Popen(
            [sys.executable, "-c", script, str(path), user],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        for user in ("alice", "bob")
    ]
    try:
        for process in processes:
            stdout, stderr = await asyncio.to_thread(process.communicate, timeout=30)
            assert process.returncode == 0, (stdout.decode(), stderr.decode())
    finally:
        for process in processes:
            if process.poll() is None:
                process.kill()
                await asyncio.to_thread(process.communicate)
    peer = make_manager(path)
    try:
        await peer.load()
        page = await peer.list_users_page("shared")
        assert {user["user_id"] for user in page["users"]} == {"alice", "bob"}
    finally:
        await peer.close()


def test_separate_caller_event_loops(tmp_path):
    instance = make_manager(tmp_path / "accounts.db")
    try:
        asyncio.run(instance.load())
        key = asyncio.run(instance.create_account("acme", "admin"))
        assert asyncio.run(instance.resolve_identity(key)).account_id == "acme"
        asyncio.run(instance.close())
        asyncio.run(instance.load())
        assert asyncio.run(instance.resolve_identity(key)).user_id == "admin"
    finally:
        asyncio.run(instance.close())
