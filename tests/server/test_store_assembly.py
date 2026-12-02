# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0

from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from openviking.server.account_stores.file import FileStore
from openviking.server.account_stores.redis_client import create_redis_client
from openviking.server.config import AccountStoreConfig
from openviking.server.identity import Role
from openviking.server.store_assembly import build_api_key_manager
from tests.server.account_store_fakes import InMemoryAGFS


@pytest.mark.parametrize("mode", ["standalone", "cluster", "sentinel"])
@pytest.mark.parametrize("command_timeout_ms", [0, 800])
def test_redis_factory_preserves_socket_timeout_semantics(monkeypatch, mode, command_timeout_ms):
    redis = pytest.importorskip("redis.asyncio")
    sentinel = pytest.importorskip("redis.asyncio.sentinel")
    constructor = Mock()
    master = Mock()
    constructor.return_value = SimpleNamespace(master_for=master, sentinels=())
    monkeypatch.setattr(redis.Redis, "from_url", constructor)
    monkeypatch.setattr("openviking.scheduling.redis_cluster.SeededRedisCluster", constructor)
    monkeypatch.setattr(sentinel, "Sentinel", constructor)
    create_redis_client(
        {
            "mode": mode,
            "master_name": "main",
            "connect_timeout_ms": 2700,
            "command_timeout_ms": command_timeout_ms,
        }
    )
    kwargs = constructor.call_args.kwargs
    assert kwargs["socket_connect_timeout"] == 2.7
    assert kwargs["socket_timeout"] == (0.8 if command_timeout_ms else None)
    if mode == "sentinel":
        for params in (kwargs["sentinel_kwargs"], master.call_args.kwargs):
            assert params["socket_connect_timeout"] == 2.7
            assert params["socket_timeout"] == kwargs["socket_timeout"]


async def test_account_store_cluster_client_recovers_after_an_outage(monkeypatch):
    cluster = pytest.importorskip("redis.asyncio.cluster")
    from redis.asyncio.connection import Connection
    from redis.exceptions import ConnectionError as RedisConnectionError
    from redis.exceptions import RedisClusterException

    replies = {"CLUSTER SLOTS": [[0, 16383, ["10.0.0.5", 6379, "node"]]], "COMMAND": {}}
    reachable = True

    async def send_packed_command(connection, *args, **kwargs):
        if not reachable:
            raise RedisConnectionError("connection refused")

    async def parse_response(node, connection, command, **kwargs):
        return replies.get(command, True)

    monkeypatch.setattr(Connection, "send_packed_command", send_packed_command)
    monkeypatch.setattr(cluster.ClusterNode, "parse_response", parse_response)
    client = create_redis_client(
        {"mode": "cluster", "endpoints": ["redis://redis:6379"], "pool_size": 2}
    ).client
    try:
        assert await client.ping()
        reachable = False
        # More failures than the pool has connections.
        for _ in range(5):
            with pytest.raises((RedisConnectionError, RedisClusterException)):
                await client.ping()
        reachable = True
        assert await client.ping()
    finally:
        await client.aclose()


@pytest.mark.parametrize("injected", [False, True])
async def test_assembled_manager_supports_account_authentication(injected):
    account_store = FileStore(SimpleNamespace(agfs=InMemoryAGFS()))
    manager = build_api_key_manager(
        "root",
        None if injected else SimpleNamespace(agfs=InMemoryAGFS()),
        account_store_provider=AccountStoreConfig(provider=" FILE ").provider,
        account_store=account_store if injected else None,
    )
    await manager.load()
    try:
        key = await manager.create_account("acme", "alice")
        identity = await manager.resolve_identity(key)
        assert (identity.account_id, identity.user_id, identity.role) == (
            "acme",
            "alice",
            Role.ADMIN,
        )
        if injected:
            user = await account_store.get_user("acme", "alice")
            assert user is not None
            assert user["role"] == Role.ADMIN
    finally:
        await manager.close()
