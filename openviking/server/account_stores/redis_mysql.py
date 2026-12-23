# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Redis read-through cache over the authoritative MySQL account store."""

from openviking.pyagfs.protocols import CacheRuntimeHandleProtocol
from openviking.server.account_stores.mysql import MySQLAccountStore
from openviking.server.account_stores.redis_sql import RedisSQLAccountStore


class RedisMySQLAccountStore(RedisSQLAccountStore):
    _database = "mysql"
    _database_label = "MySQL"
    _store_type = MySQLAccountStore
    _key_prefix = "ov:account-cache"

    def __init__(
        self,
        *,
        service_name: str,
        params: dict[str, object] | None = None,
        mysql_store: MySQLAccountStore | None = None,
        cache_runtime: CacheRuntimeHandleProtocol | None = None,
        bootstrap_default_account: bool = True,
    ) -> None:
        super().__init__(
            service_name=service_name,
            params=params,
            authority=mysql_store,
            cache_runtime=cache_runtime,
            bootstrap_default_account=bootstrap_default_account,
        )
