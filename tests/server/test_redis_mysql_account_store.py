# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Account authentication contracts against Redis and either SQL backend."""

import asyncio
import base64
import json
import os
import threading
from types import SimpleNamespace
from uuid import uuid4

import pytest
from sqlalchemy import create_engine, delete

from openviking.server.account_stores.base import AccountStore
from openviking.server.account_stores.sql_schema import Account, Base
from openviking.server.store_assembly import build_account_store
from openviking.utils.agfs_utils import RagfsBindingConfig, create_agfs_client
from openviking_cli.utils.config.agfs_config import AGFSConfig
from openviking_cli.utils.config.cache_config import CacheConfig


class _CacheRuntimeObserver:
    """Forward a native CacheRuntime while allowing test-time observation."""

    def __init__(self, runtime):
        """Store the native Runtime handle."""
        self._runtime = runtime

    @property
    def default_ttl_seconds(self):
        """Return the native Runtime default TTL."""
        return self._runtime.default_ttl_seconds

    def register_script(self, script_id: str, redis_lua: str) -> None:
        """Register a script through the native Runtime."""
        self._runtime.register_script(script_id, redis_lua)

    async def execute_script(self, script_id: str, keys: list[str], args: list[bytes]):
        """Execute a registered script through the native Runtime."""
        return await self._runtime.execute_script(script_id, keys, args)

    async def ping(self) -> None:
        """Check the native Runtime provider."""
        await self._runtime.ping()


@pytest.fixture(params=["mysql", "postgres"])
async def backend(tmp_path, request):
    database = request.param
    env = f"OV_TEST_{database.upper()}"
    connection_json = os.environ.get(env)
    endpoint = os.environ.get("OV_TEST_REDIS")
    if not connection_json or not endpoint:
        pytest.skip(f"Set {env} (JSON) and OV_TEST_REDIS for account-store contracts")
    redis = pytest.importorskip("redis")
    params = json.loads(connection_json)
    service = f"test-{uuid4().hex}"
    inspection = redis.Redis.from_url(endpoint, decode_responses=True)
    stores: list[AccountStore] = []
    cache_client = create_agfs_client(
        RagfsBindingConfig(
            agfs=AGFSConfig(path=str(tmp_path), backend="local"),
            cache=CacheConfig(
                instances={
                    "default": {"provider": "redis", "params": {"endpoints": [endpoint]}},
                    "accountstore": {
                        "provider": "redis",
                        "params": {"endpoints": [endpoint], "default_ttl_seconds": 90},
                    },
                }
            ),
            service_name=service,
            required_cache_instances={"Redis SQL Account Store": "accountstore"},
        )
    )
    cache_runtime = _CacheRuntimeObserver(cache_client.cache_runtime("accountstore"))

    def make_store(cache_options=None):
        store = build_account_store(
            viking_fs=SimpleNamespace(agfs=SimpleNamespace(cache_runtime=lambda _: cache_runtime)),
            api_key_hashing_enabled=False,
            service_name=service,
            account_store_provider=f"redis_{database}",
            account_store_params={
                database: params,
                "cache": {"instance": "accountstore", **(cache_options or {})},
            },
            account_store_watch_enabled=False,
            account_store_watch_interval_seconds=30,
        )
        stores.append(store)
        return store

    reader, writer = make_store(), make_store()
    authority = writer._authority
    url = authority._url
    if database == "mysql":
        url = url.set(drivername="mysql+pymysql")
    engine = create_engine(url, connect_args=authority._engine_options.get("connect_args", {}))
    account_tag = base64.urlsafe_b64encode(f"{service}\0acme".encode()).decode().rstrip("=")
    key_pattern = f"{reader._key_prefix}:v2:{{{account_tag}}}:*"
    try:
        Base.metadata.create_all(engine)
        await reader.load()
        await writer.load()
        # Seed through SQL so the first Redis authentication is genuinely cold.
        await authority.create_account_with_api_key("acme", "admin", "admin-key")
        await authority.create_user_with_api_key("acme", "alice", "user", "old-key")
        yield SimpleNamespace(
            reader=reader,
            writer=writer,
            sql=reader._authority,
            database=database,
            inspection=inspection,
            key_pattern=key_pattern,
            make_store=make_store,
        )
    finally:
        for store in reversed(stores):
            await store.close()
        keys = list(inspection.scan_iter(match=key_pattern))
        if keys:
            inspection.delete(*keys)
        inspection.close()
        with engine.begin() as connection:
            connection.execute(delete(Account).where(Account.service_name == service))
        engine.dispose()


async def snapshot(store, key="old-key"):
    return await store.get_auth_snapshot(key, account_id_hint="acme", user_id_hint="alice")


@pytest.mark.asyncio
async def test_account_cache_payload_ttl(backend):
    user = await backend.reader.get_user("acme", "alice")
    assert user is not None
    keys = list(backend.inspection.scan_iter(match=backend.key_pattern))
    payloads = [key for key in keys if ":g:" in key]
    assert len(payloads) == 1
    payload = payloads[0]
    assert 55_000 < backend.inspection.pttl(payload) <= 60_000
    if backend.database == "postgres":
        assert payload.startswith("ov:redis-postgres:account-cache:")
    backend.inspection.delete(payload)
    reader = backend.make_store({"ttl_seconds": 1})
    await reader.load()
    await reader.get_user("acme", "alice")
    assert 0 < backend.inspection.pttl(payload) <= 1000

    await backend.sql.set_role("acme", "alice", "admin")

    async def wait_for_expiry():
        while backend.inspection.exists(payload):
            await asyncio.sleep(0.05)

    await asyncio.wait_for(wait_for_expiry(), timeout=5)
    assert (await reader.get_user("acme", "alice"))["role"] == "admin"


async def wait(event):
    assert await asyncio.to_thread(event.wait, 5), "operation did not reach its gate"


@pytest.fixture
def paused_snapshot(backend, monkeypatch):
    gate = SimpleNamespace(
        started=threading.Event(),
        release=threading.Event(),
        joined=threading.Event(),
        cancelled=threading.Event(),
        settled=threading.Event(),
        cleanup=threading.Event(),
        calls=0,
    )
    gate.cleanup.set()
    original = backend.sql.get_auth_snapshot
    execute_script = backend.reader._cache_runtime.execute_script
    reads = 0

    async def observed_execute(script_id, keys, args):
        nonlocal reads
        result = await execute_script(script_id, keys, args)
        if script_id == "accountstore.v2.read_generations":
            reads += 1
            if reads == 2:
                gate.joined.set()
        return result

    async def paused(*args, **kwargs):
        gate.calls += 1
        value = await original(*args, **kwargs)
        if gate.calls == 1:
            gate.started.set()
            try:
                await wait(gate.release)
            except asyncio.CancelledError:
                gate.cancelled.set()
                await wait(gate.cleanup)
                raise
            finally:
                gate.settled.set()
        return value

    monkeypatch.setattr(backend.reader._cache_runtime, "execute_script", observed_execute)
    monkeypatch.setattr(backend.sql, "get_auth_snapshot", paused)
    yield gate
    gate.release.set()
    gate.cleanup.set()


@pytest.mark.parametrize("user_id", ["alice", None], ids=["user", "account"])
async def test_trusted_snapshot_hot_read_and_cross_replica_invalidation(
    backend, monkeypatch, user_id
):
    reader, writer = backend.reader, backend.writer
    scripts = []
    sql_calls = 0
    execute_script = reader._cache_runtime.execute_script
    load = backend.sql.get_trusted_auth_snapshot

    async def observe_script(script_id, keys, args):
        scripts.append(script_id)
        return await execute_script(script_id, keys, args)

    async def observe_sql(*args):
        nonlocal sql_calls
        sql_calls += 1
        return await load(*args)

    monkeypatch.setattr(reader._cache_runtime, "execute_script", observe_script)
    monkeypatch.setattr(backend.sql, "get_trusted_auth_snapshot", observe_sql)

    async def read():
        return await reader.get_trusted_auth_snapshot("acme", "alice")

    initial = await read()
    assert initial["user"] == {"user_id": "alice", "role": "user"}
    assert initial["group_ids"] == ()
    assert initial["deletion"] is None
    assert sql_calls == 1
    scripts.clear()
    assert await read() == initial
    assert scripts == ["accountstore.v2.read_generations"]
    assert sql_calls == 1

    await writer.set_role("acme", "alice", "admin")
    assert (await read())["user"]["role"] == "admin"
    await writer.create_group("acme", "team")
    await writer.add_group_members("acme", "team", ["alice"])
    assert (await read())["group_ids"] == ("team",)
    await writer.begin_deletion(
        "acme", user_id, task_id="delete", owner_account_id="system", owner_user_id="system"
    )
    deleting = await read()
    assert deleting["deletion"] == {
        "task_id": "delete",
        "owner_account_id": "system",
        "owner_user_id": "system",
    }
    scripts.clear()
    assert await read() == deleting
    assert scripts == ["accountstore.v2.read_generations"]
    assert sql_calls == 4

    async def offline(*args):
        raise OSError("offline")

    monkeypatch.setattr(reader._cache_runtime, "execute_script", offline)
    assert await read() == deleting
    assert sql_calls == 5


@pytest.mark.parametrize("user_id", ["alice", None], ids=["user", "account"])
async def test_cached_snapshot_observes_role_groups_and_deletion(backend, user_id):
    reader, writer = backend.reader, backend.writer
    await snapshot(reader)
    await snapshot(reader)
    await writer.set_role("acme", "alice", "admin")
    await writer.create_group("acme", "team")
    await writer.add_group_members("acme", "team", ["alice"])
    assert await snapshot(reader) == {
        "account_id": "acme",
        "user_id": "alice",
        "role": "admin",
        "group_ids": ("team",),
    }
    await writer.delete_group("acme", "team")
    assert (await snapshot(reader))["group_ids"] == ()
    await writer.begin_deletion(
        "acme", user_id, task_id="delete", owner_account_id="system", owner_user_id="system"
    )
    assert await snapshot(reader) is None


@pytest.mark.parametrize("cold", [True, False], ids=["cold", "warm"])
@pytest.mark.parametrize("user_id", ["alice", None], ids=["user", "account"])
async def test_revoke_does_not_join_or_publish_an_earlier_snapshot(
    backend, monkeypatch, cold, user_id
):
    if not cold:
        await snapshot(backend.reader)
    started, release = threading.Event(), threading.Event()
    original = backend.sql.get_auth_snapshot
    first = True

    async def paused(*args, **kwargs):
        nonlocal first
        value = await original(*args, **kwargs)
        if first:
            first = False
            started.set()
            await wait(release)
        return value

    monkeypatch.setattr(backend.sql, "get_auth_snapshot", paused)
    old_read = asyncio.create_task(snapshot(backend.reader))
    try:
        await wait(started)
        await backend.writer.revoke_active_api_keys("acme", user_id)
        assert await asyncio.wait_for(snapshot(backend.reader), 5) is None
        release.set()
        assert (await old_read)["user_id"] == "alice"
        assert await snapshot(backend.reader) is None
    finally:
        release.set()
        await asyncio.gather(old_read, return_exceptions=True)


async def test_cancelling_one_waiter_preserves_the_shared_read(backend, paused_snapshot):
    gate = paused_snapshot
    first = asyncio.create_task(snapshot(backend.reader))
    second = None
    try:
        await wait(gate.started)
        second = asyncio.create_task(snapshot(backend.reader))
        await wait(gate.joined)
        first.cancel()
        with pytest.raises(asyncio.CancelledError):
            await first
        gate.release.set()
        assert (await second)["user_id"] == "alice"
        assert gate.calls == 1
        assert not gate.cancelled.is_set()
    finally:
        gate.release.set()
        await asyncio.gather(first, *([second] if second else []), return_exceptions=True)


async def test_close_waits_for_orphan_read_cleanup(backend, paused_snapshot):
    gate = paused_snapshot
    read = asyncio.create_task(snapshot(backend.reader))
    closing = None
    try:
        await wait(gate.started)
        read.cancel()
        with pytest.raises(asyncio.CancelledError):
            await read
        gate.cleanup.clear()
        closing = asyncio.create_task(backend.reader.close())
        await wait(gate.cancelled)
        assert not closing.done()
        gate.cleanup.set()
        await closing
        assert gate.settled.is_set()
        assert (await snapshot(backend.writer))["user_id"] == "alice"
    finally:
        gate.release.set()
        gate.cleanup.set()
        await asyncio.gather(read, *([closing] if closing else []), return_exceptions=True)


async def test_redis_failure_reads_authority_and_preserves_database_errors(backend, monkeypatch):
    await snapshot(backend.reader)
    await snapshot(backend.reader)
    await backend.sql.set_role("acme", "alice", "admin")

    async def offline(*args, **kwargs):
        raise OSError("offline")

    monkeypatch.setattr(backend.reader._cache_runtime, "execute_script", offline)
    assert (await snapshot(backend.reader))["role"] == "admin"
    with monkeypatch.context() as patch:
        patch.setattr(backend.sql, "get_auth_snapshot", offline)
        with pytest.raises(OSError, match="offline"):
            await snapshot(backend.reader)
    assert (await snapshot(backend.reader))["role"] == "admin"


async def test_cancelled_startup_releases_the_runtime(backend, monkeypatch):
    await backend.reader.close()
    await backend.writer.close()
    started = threading.Event()
    threads = []
    ping = backend.reader._cache_runtime.ping

    async def blocked_ping():
        await ping()
        threads.append(threading.current_thread())
        started.set()
        await asyncio.Future()

    with monkeypatch.context() as patch:
        patch.setattr(backend.reader._cache_runtime, "ping", blocked_ping)
        loading = asyncio.create_task(backend.reader.load())
        try:
            await wait(started)
            loading.cancel()
            with pytest.raises(asyncio.CancelledError):
                await loading
            await asyncio.to_thread(threads[0].join, 5)
            assert not threads[0].is_alive()
        finally:
            loading.cancel()
            await asyncio.gather(loading, return_exceptions=True)
    await backend.reader.load()
    assert (await snapshot(backend.reader))["user_id"] == "alice"


async def test_main_batch_membership_and_conditional_key_rotation_invalidate_snapshots(
    backend, monkeypatch
):
    from openviking_cli.exceptions import UnauthenticatedError

    reader, writer = backend.reader, backend.writer
    await writer.create_user_with_api_key("acme", "bob", "user", "bob-key")
    await snapshot(reader)
    await snapshot(reader)
    await writer.create_group("acme", "team")
    assert await writer.add_group_members("acme", "team", ["alice", "bob", "alice"])
    assert (await snapshot(reader))["group_ids"] == ("team",)
    assert (await reader.get_auth_snapshot("bob-key"))["group_ids"] == ("team",)
    assert await writer.remove_group_members("acme", "team", ["alice", "bob", "alice"])
    assert (await snapshot(reader))["group_ids"] == ()
    assert (await reader.get_auth_snapshot("bob-key"))["group_ids"] == ()

    await writer.add_group_members("acme", "team", ["alice"])
    assert (await snapshot(reader))["group_ids"] == ("team",)
    remove = writer._authority.remove_group_members

    async def commit_before_connection_loss(*args, **kwargs):
        assert await remove(*args, **kwargs)
        raise OSError("connection lost after commit")

    with monkeypatch.context() as patch:
        patch.setattr(writer._authority, "remove_group_members", commit_before_connection_loss)
        with pytest.raises(OSError, match="connection lost after commit"):
            await writer.remove_group_members("acme", "team", ["alice", "alice"])
    assert await writer.get_group_members("acme", "team") == []
    assert (await snapshot(reader))["group_ids"] == ()

    await writer.replace_active_user_api_key("acme", "alice", "new-key", expected_api_key="old-key")
    assert await snapshot(reader) is None
    assert (await snapshot(reader, "new-key"))["user_id"] == "alice"
    with pytest.raises(UnauthenticatedError):
        await writer.replace_active_user_api_key(
            "acme", "alice", "another-key", expected_api_key="old-key"
        )
    assert (await snapshot(reader, "new-key"))["user_id"] == "alice"


async def test_frozen_metadata_reads_use_authoritative_user_rows(backend, monkeypatch):
    reader, writer = backend.reader, backend.writer
    await writer.create_user_with_api_key("acme", "bob", "user", "bob-key")
    for user_id in ("alice", "bob"):
        await writer.set_frozen_file("acme", user_id, "resources/a.md", True)
    loads = []
    original = backend.sql.get_frozen_files

    async def observe(account_id, user_id):
        loads.append(user_id)
        return await original(account_id, user_id)

    monkeypatch.setattr(backend.sql, "get_frozen_files", observe)
    for _ in range(2):
        for user_id in ("alice", "bob"):
            assert await reader.get_frozen_files("acme", user_id) == (
                f"viking://user/{user_id}/resources/a.md",
            )
    assert loads == ["alice", "bob", "alice", "bob"]
    await writer.set_frozen_file("acme", "bob", "resources/b.md", True)
    assert await reader.get_frozen_files("acme", "alice") == ("viking://user/alice/resources/a.md",)
    assert loads == ["alice", "bob", "alice", "bob", "alice"]
    assert await reader.get_frozen_files("acme", "bob") == (
        "viking://user/bob/resources/a.md",
        "viking://user/bob/resources/b.md",
    )
    assert loads == ["alice", "bob", "alice", "bob", "alice", "bob"]


@pytest.mark.asyncio
async def test_malformed_cached_user_and_group_payloads_fall_back_to_authority():
    from unittest.mock import AsyncMock

    from openviking.server.account_stores.redis_mysql import RedisMySQLAccountStore

    kv: dict[str, str] = {}

    async def run_script(sid: str, keys: list[str], args: list[bytes]):
        if sid == "accountstore.v2.read_generations":
            ag = kv.setdefault(keys[0], args[0].decode())
            ug = kv.setdefault(keys[1], args[1].decode())
            return [ag, ug, kv.get(f"{keys[2]}:g:{ag}:{ug}")]
        kv[keys[2]] = args[3].decode()
        return 1

    alice = {"user_id": "alice", "role": "user"}
    get_user = AsyncMock(side_effect=lambda _, u: dict(alice) if u == "alice" else None)
    get_groups = AsyncMock(return_value=("eng",))
    noop = AsyncMock()
    cache = SimpleNamespace(
        default_ttl_seconds=60,
        register_script=lambda *_: None,
        ping=noop,
        execute_script=run_script,
    )
    sql = SimpleNamespace(
        _service_name="svc", load=noop, close=noop, get_user=get_user, get_user_group_ids=get_groups
    )
    store = RedisMySQLAccountStore(
        service_name="svc",
        params={"cache": {"instance": "c"}},
        mysql_store=sql,
        cache_runtime=cache,
    )
    await store.load()
    try:
        assert await store.get_user("acme", "none") is None
        assert await store.get_user("acme", "none") is None and get_user.call_count == 1
        assert await store.get_user("acme", "alice") == alice
        ukey = next(k for k in kv if k.startswith(f"{store._user_key('acme', 'alice')}:g:"))
        for bad in (
            42,
            {"x": 1},
            {"user_id": "bob", "role": "user"},
            {"user_id": "alice", "role": "x"},
        ):
            kv[ukey], n = json.dumps({"found": True, "value": bad}), get_user.call_count
            assert await store.get_user("acme", "alice") == alice and get_user.call_count == n + 1
            assert await store.get_user("acme", "alice") == alice and get_user.call_count == n + 1
        assert await store.get_user_group_ids("acme", "alice") == ("eng",)
        gkey = next(k for k in kv if k.startswith(f"{store._group_ids_key('acme', 'alice')}:g:"))
        kv[gkey], n = json.dumps({"found": True, "value": []}), get_groups.call_count
        assert await store.get_user_group_ids("acme", "alice") == () and get_groups.call_count == n
        for found, val in ((False, None), (True, "admins"), (True, 99), (True, ["eng", 1])):
            kv[gkey], n = json.dumps({"found": found, "value": val}), get_groups.call_count
            assert await store.get_user_group_ids("acme", "alice") == ("eng",)
            assert get_groups.call_count == n + 1
            assert await store.get_user_group_ids("acme", "alice") == ("eng",)
            assert get_groups.call_count == n + 1
    finally:
        await store.close()
