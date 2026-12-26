# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Application-scoped dependency binding for complete account stores."""

from __future__ import annotations

from pathlib import Path
from typing import TYPE_CHECKING, cast

from openviking.server.account_stores.base import AccountStore
from openviking.server.account_stores.file import FileStore
from openviking.storage.viking_fs import VikingFS
from openviking_cli.exceptions import InvalidArgumentError

if TYPE_CHECKING:
    from openviking.server.account_stores.redis_sql import RedisSQLAccountStore
    from openviking.server.api_keys.key_mgr import APIKeyManager


REDIS_ACCOUNT_PROVIDERS = {"redis_mysql", "redis_postgres"}


def redis_account_store_class(provider: str) -> type[RedisSQLAccountStore]:
    if provider == "redis_mysql":
        try:
            from openviking.server.account_stores.redis_mysql import RedisMySQLAccountStore
        except ImportError:
            raise RuntimeError("Redis MySQL account storage requires openviking[mysql]") from None
        return RedisMySQLAccountStore
    if provider == "redis_postgres":
        try:
            from openviking.server.account_stores.redis_postgres import RedisPostgresAccountStore
        except ImportError:
            raise RuntimeError(
                "Redis PostgreSQL account storage requires openviking[postgres]"
            ) from None
        return RedisPostgresAccountStore
    raise InvalidArgumentError(f"Unknown Redis account store provider '{provider}'")


def build_api_key_manager(
    root_key: str,
    viking_fs: VikingFS | None,
    *,
    api_key_hashing_enabled: bool = False,
    service_name: str | None = None,
    workspace: str | Path | None = None,
    account_store_provider: str = "file",
    account_store_params: dict[str, object] | None = None,
    account_store_watch_enabled: bool = False,
    account_store_watch_interval_seconds: float = 30.0,
    bootstrap_default_account: bool = True,
    issue_user_keys: bool = True,
    account_store: AccountStore | None = None,
) -> APIKeyManager:
    """Assemble the API key facade over one complete account store."""
    from openviking.server.api_keys.key_mgr import APIKeyManager

    provider = account_store_provider.strip().lower()
    store = build_account_store(
        viking_fs=viking_fs,
        api_key_hashing_enabled=api_key_hashing_enabled,
        service_name=service_name,
        workspace=workspace,
        account_store_provider=provider,
        account_store_params=account_store_params,
        account_store_watch_enabled=account_store_watch_enabled,
        account_store_watch_interval_seconds=account_store_watch_interval_seconds,
        bootstrap_default_account=bootstrap_default_account,
        account_store=account_store,
    )
    return APIKeyManager(root_key, store, issue_user_keys=issue_user_keys)


def build_account_store(
    *,
    viking_fs: VikingFS | None,
    api_key_hashing_enabled: bool,
    service_name: str | None = None,
    workspace: str | Path | None = None,
    account_store_provider: str,
    account_store_params: dict[str, object] | None,
    account_store_watch_enabled: bool,
    account_store_watch_interval_seconds: float,
    bootstrap_default_account: bool = True,
    account_store: AccountStore | None = None,
) -> AccountStore:
    """Create one complete account store from the configured provider."""
    if account_store is not None:
        return account_store

    provider = account_store_provider.strip().lower()
    if (
        provider in (REDIS_ACCOUNT_PROVIDERS | {"mysql", "postgres", "sqlite"})
        and service_name is None
    ):
        raise InvalidArgumentError(
            f"service_name is required for the {provider} account store provider"
        )
    if provider == "file":
        file_system = cast(VikingFS, viking_fs)
        return FileStore(
            viking_fs=file_system,
            params=dict(account_store_params or {}),
            api_key_hashing_enabled=api_key_hashing_enabled,
            watch_enabled=account_store_watch_enabled,
            watch_interval_seconds=account_store_watch_interval_seconds,
            bootstrap_default_account=bootstrap_default_account,
        )
    if provider == "sqlite":
        from openviking.server.account_stores.sqlite import SQLiteAccountStore

        params = dict(account_store_params or {})
        if "path" not in params:
            if workspace is None:
                raise InvalidArgumentError(
                    "SQLite account storage requires workspace when params.path is omitted"
                )
            params["path"] = str(Path(workspace).expanduser().resolve() / "_system" / "accounts.db")
        return SQLiteAccountStore(
            service_name=service_name,
            params=params,
            bootstrap_default_account=bootstrap_default_account,
        )
    if provider == "http":
        from openviking.server.account_stores.http import HTTPAccountStore

        return HTTPAccountStore(
            params=account_store_params,
            bootstrap_default_account=bootstrap_default_account,
        )
    if provider == "postgres":
        try:
            from openviking.server.account_stores.postgres import PostgresAccountStore
        except ImportError:
            raise RuntimeError("PostgreSQL account storage requires openviking[postgres]") from None
        return PostgresAccountStore(
            service_name=service_name,
            params=account_store_params,
            bootstrap_default_account=bootstrap_default_account,
        )
    if provider == "mysql":
        try:
            from openviking.server.account_stores.mysql import MySQLAccountStore
        except ImportError:
            raise RuntimeError("MySQL account storage requires openviking[mysql]") from None
        return MySQLAccountStore(
            service_name=service_name,
            params=account_store_params,
            bootstrap_default_account=bootstrap_default_account,
        )
    if provider in REDIS_ACCOUNT_PROVIDERS:
        if viking_fs is None:
            raise InvalidArgumentError(f"{provider} account storage requires VikingFS")
        store_class = redis_account_store_class(provider)
        cache_instance = store_class.cache_instance_from_params(account_store_params)
        return store_class(
            service_name=service_name,
            params=account_store_params,
            cache_runtime=viking_fs.agfs.cache_runtime(cache_instance),
            bootstrap_default_account=bootstrap_default_account,
        )
    raise InvalidArgumentError(
        f"Unknown account store provider '{account_store_provider}'. "
        "Available providers: file, mysql, redis_mysql, postgres, redis_postgres, sqlite, http"
    )
