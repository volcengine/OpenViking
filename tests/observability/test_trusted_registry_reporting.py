"""Trusted registration reports only newly committed spaces and memberships."""

import asyncio
import json
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, Mock

import pytest
from sqlalchemy.exc import IntegrityError

from openviking.observability.events import get_event_bus, try_publish_event
from openviking.observability.reporting import runtime
from openviking.server.account_stores.mysql import MySQLAccountStore
from openviking.server.account_stores.redis_mysql import RedisMySQLAccountStore
from openviking.server.account_stores.sql_schema import Account
from openviking.server.auth.plugins import trusted
from openviking.server.identity import Role
from openviking.server.store_assembly import build_api_key_manager
from tests.server.account_store_fakes import InMemoryAGFS

ACCOUNTS_PATH = "/local/_system/accounts.json"


@pytest.fixture
def records(monkeypatch):
    rows = []
    monkeypatch.setattr(runtime, "is_reporting_enabled", lambda: True)
    bus = get_event_bus()
    bus.register(
        "test_trusted_registry_reporting",
        runtime.make_subscriber(
            SimpleNamespace(report=rows.append),
            {
                "telemetry": {
                    "deployment": {
                        "account_id": "cloud",
                        "resource_id": "library",
                        "region": "local",
                    }
                }
            },
        ),
    )
    try:
        yield rows
    finally:
        bus.unregister("test_trusted_registry_reporting")


def identities(rows):
    return [(row["event_name"], row["ov_account_id"], row["ov_user_id"]) for row in rows]


@asynccontextmanager
async def file_manager(agfs):
    manager = build_api_key_manager(
        "root",
        SimpleNamespace(agfs=agfs),
        bootstrap_default_account=False,
        issue_user_keys=False,
    )
    await manager.load()
    try:
        yield manager
    finally:
        await manager.close()


async def test_file_trusted_registration_reports_new_identities_once(records):
    agfs = InMemoryAGFS()
    async with file_manager(agfs) as manager:
        assert await manager.ensure_trusted_identities({"acme": {"alice", "bob"}}) == {
            "created_accounts": 1,
            "created_users": 2,
        }
        assert identities(records) == [
            ("space_change", "acme", ""),
            ("membership_change", "acme", "alice"),
            ("membership_change", "acme", "bob"),
        ]
        for row in records:
            assert (row["account_id"], row["resource_id"], row["region"]) == (
                "cloud",
                "library",
                "local",
            )
            assert row["change_type"] == "created"
            assert row["registration_source"] == "trusted_auto"
            assert row["log_source"] == "ov"
            assert row["event_id"]
        assert all(row["role"] == "user" for row in records[1:])
        users = json.loads(agfs.read("/local/acme/_system/users.json"))["users"]
        assert users == {"alice": {"role": "user"}, "bob": {"role": "user"}}

        records.clear()
        assert await manager.ensure_trusted_identities({"acme": {"alice", "bob"}}) == {
            "created_accounts": 0,
            "created_users": 0,
        }
        assert records == []
        await manager.ensure_trusted_identities({"acme": {"alice", "charlie"}})
        assert identities(records) == [("membership_change", "acme", "charlie")]


async def test_file_concurrent_registration_uses_persisted_identity_state(records):
    agfs = InMemoryAGFS()
    async with file_manager(agfs) as first, file_manager(agfs) as second:
        results = await asyncio.gather(
            first.ensure_trusted_identities({"acme": {"alice"}}),
            second.ensure_trusted_identities({"acme": {"alice"}}),
        )
    assert sum(result["created_accounts"] for result in results) == 1
    assert sum(result["created_users"] for result in results) == 1
    assert identities(records) == [
        ("space_change", "acme", ""),
        ("membership_change", "acme", "alice"),
    ]


async def test_file_failed_space_write_reports_nothing_until_retry(records, monkeypatch):
    agfs = InMemoryAGFS()
    async with file_manager(agfs) as manager:
        write = agfs.write
        monkeypatch.setattr(agfs, "write", Mock(side_effect=OSError("write unavailable")))
        with pytest.raises(OSError, match="write unavailable"):
            await manager.ensure_trusted_identities({"acme": {"alice"}})
        assert records == []
        monkeypatch.setattr(agfs, "write", write)
        await manager.ensure_trusted_identities({"acme": {"alice"}})
    assert identities(records) == [
        ("space_change", "acme", ""),
        ("membership_change", "acme", "alice"),
    ]


async def test_trusted_flush_retries_partial_file_batch_without_duplicate_events(
    records,
    monkeypatch,
):
    agfs = InMemoryAGFS()
    async with file_manager(agfs) as manager:
        plugin = trusted.TrustedAuthPlugin()
        plugin._api_key_manager = manager
        plugin._pending = {"acme": {"alice"}, "globex": {"bob"}}
        plugin._pending_count = 2
        monkeypatch.setattr(trusted, "get_openviking_config", lambda: None)
        monkeypatch.setattr(trusted, "validate_cluster_resources", lambda config: None)
        write = agfs.write

        def fail_second_membership(path, content, ctx=None):
            if path == "/local/globex/_system/users.json":
                raise OSError("second membership write failed")
            return write(path, content, ctx)

        monkeypatch.setattr(agfs, "write", fail_second_membership)
        await plugin.flush_trusted_identities()
        assert set(json.loads(agfs.read(ACCOUNTS_PATH))["accounts"]) == {"acme", "globex"}
        assert identities(records) == [
            ("space_change", "acme", ""),
            ("space_change", "globex", ""),
            ("membership_change", "acme", "alice"),
        ]
        assert plugin._pending == {"acme": {"alice"}, "globex": {"bob"}}
        records.clear()

        monkeypatch.setattr(agfs, "write", write)
        await plugin.flush_trusted_identities()
        assert identities(records) == [("membership_change", "globex", "bob")]
        assert plugin._pending == {}
        assert plugin._pending_count == 0
        assert await manager.get_registered_user_role("globex", "bob") == Role.USER


async def test_trusted_registration_preserves_existing_member_role(records):
    agfs = InMemoryAGFS()
    agfs.write(ACCOUNTS_PATH, json.dumps({"accounts": {"acme": {}}}).encode())
    agfs.write(
        "/local/acme/_system/users.json",
        json.dumps({"users": {"alice": {"role": "admin"}}}).encode(),
    )
    async with file_manager(agfs) as manager:
        await manager.ensure_trusted_identities({"acme": {"alice", "bob"}})
        assert await manager.get_registered_user_role("acme", "alice") == Role.ADMIN
    assert identities(records) == [("membership_change", "acme", "bob")]


async def test_disabled_reporting_preserves_trusted_registration(records, monkeypatch):
    monkeypatch.setattr(runtime, "is_reporting_enabled", lambda: False)
    async with file_manager(InMemoryAGFS()) as manager:
        assert await manager.ensure_trusted_identities({"acme": {"alice"}}) == {
            "created_accounts": 1,
            "created_users": 1,
        }
    assert records == []


def test_legacy_registration_event_keeps_unknown_source(records):
    try_publish_event(
        "membership_change",
        {"account_id": "acme", "user_id": "alice", "change_type": "created", "role": "user"},
    )
    assert identities(records) == [("membership_change", "acme", "alice")]
    assert "registration_source" not in records[0]


def sql_store(*sessions):
    """Use the real store/transaction path with controlled DB session outcomes."""

    async def run(operation):
        return await operation()

    store = object.__new__(MySQLAccountStore)
    store._service_name = "test"
    store._sql_runtime = SimpleNamespace(run=run)
    store._sessions = Mock(side_effect=sessions)
    return store


def sql_session(account=None, users=(), *, commit=None):
    session = MagicMock()
    session.__aenter__.return_value = session
    session.__aexit__.return_value = False
    session.begin.return_value.__aexit__.return_value = False
    session.begin.return_value.__aexit__.side_effect = commit
    session.begin_nested.return_value.__aexit__.return_value = False
    session.scalar = AsyncMock(return_value=account)
    session.scalars = AsyncMock(return_value=SimpleNamespace(all=lambda: list(users)))
    session.flush = AsyncMock()
    return session


async def test_sql_trusted_registration_reports_after_commit(records):
    def commit(*args):
        assert records == []
        return False

    store = sql_store(sql_session(commit=commit))
    assert await store.ensure_trusted_identities({"acme": {"alice"}}) == {
        "created_accounts": 1,
        "created_users": 1,
    }
    assert identities(records) == [
        ("space_change", "acme", ""),
        ("membership_change", "acme", "alice"),
    ]
    assert records[1]["role"] == "user"
    assert all(row["registration_source"] == "trusted_auto" for row in records)


@pytest.mark.parametrize("failure", ["flush", "commit"])
async def test_sql_failed_transaction_reports_no_creation(records, failure):
    session = sql_session()
    if failure == "flush":
        session.flush.side_effect = OSError("database unavailable")
    else:
        session.begin.return_value.__aexit__.side_effect = OSError("database unavailable")
    with pytest.raises(OSError, match="database unavailable"):
        await sql_store(session).ensure_trusted_identities({"acme": {"alice"}})
    assert records == []


async def test_sql_partial_batch_preserves_committed_events_and_retry_skips_existing(records):
    committed = Account(account_id="acme", account_pk=1)
    store = sql_store(
        sql_session(),
        sql_session(commit=OSError("second commit failed")),
        sql_session(account=committed, users=["alice"]),
        sql_session(),
    )
    batch = {"acme": {"alice"}, "globex": {"bob"}}
    with pytest.raises(OSError, match="second commit failed"):
        await store.ensure_trusted_identities(batch)
    assert identities(records) == [
        ("space_change", "acme", ""),
        ("membership_change", "acme", "alice"),
    ]
    records.clear()
    assert await store.ensure_trusted_identities(batch) == {
        "created_accounts": 1,
        "created_users": 1,
    }
    assert identities(records) == [
        ("space_change", "globex", ""),
        ("membership_change", "globex", "bob"),
    ]


@pytest.mark.parametrize("concurrent_account_insert", [False, True])
async def test_sql_existing_or_concurrent_space_only_reports_new_member(
    records,
    concurrent_account_insert,
):
    existing = Account(account_id="acme", account_pk=1)
    session = sql_session(account=existing, users=["alice"])
    if concurrent_account_insert:
        session.scalar.side_effect = [None, existing]
        session.flush.side_effect = IntegrityError("insert", {}, Exception("duplicate"))
    store = sql_store(session)
    assert await store.ensure_trusted_identities({"acme": {"alice", "bob"}}) == {
        "created_accounts": 0,
        "created_users": 1,
    }
    assert identities(records) == [("membership_change", "acme", "bob")]


async def test_sql_deleting_space_reports_no_creation(records):
    session = sql_session(account=Account(account_id="acme", deletion_task_id="deleting"))
    assert await sql_store(session).ensure_trusted_identities({"acme": {"alice"}}) == {
        "created_accounts": 0,
        "created_users": 0,
    }
    assert records == []


async def test_redis_cleanup_failure_keeps_sql_creation_events_once(records):
    store = object.__new__(RedisMySQLAccountStore)
    store._mysql = sql_store(
        sql_session(),
        sql_session(account=Account(account_id="acme", account_pk=1), users=["alice"]),
    )
    store._bump_generation = AsyncMock(side_effect=OSError("redis unavailable"))
    assert await store.ensure_trusted_identities({"acme": {"alice"}}) == {
        "created_accounts": 1,
        "created_users": 1,
    }
    assert await store.ensure_trusted_identities({"acme": {"alice"}}) == {
        "created_accounts": 0,
        "created_users": 0,
    }
    assert identities(records) == [
        ("space_change", "acme", ""),
        ("membership_change", "acme", "alice"),
    ]
