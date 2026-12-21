# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Redis read-through cache over the authoritative PostgreSQL account store."""

from openviking.server.account_stores.postgres import PostgresAccountStore
from openviking.server.account_stores.redis_sql import RedisSQLAccountStore


class RedisPostgresAccountStore(RedisSQLAccountStore):
    _database = "postgres"
    _database_label = "PostgreSQL"
    _store_type = PostgresAccountStore
    _key_prefix = "ov:redis-postgres:account-cache"
    _default_ttl_seconds = 60
