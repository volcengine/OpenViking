# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Public configuration for the shared metadata store."""

from pathlib import Path
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, SecretStr, ValidationInfo, field_validator

from openviking_cli.utils.logger import get_logger

from .http_store_config import HTTPConnectionConfig, decode_store_key

logger = get_logger(__name__)


def reject_legacy_meta_store_config(storage: Any, server: Any = None) -> None:
    """Reject removed backend entries while retaining account policy settings."""
    legacy = []
    if isinstance(storage, dict):
        legacy.extend(
            f"storage.{name}"
            for name in ("task_store", "watch_store", "compile_store")
            if name in storage
        )
    if isinstance(server, dict):
        account_store = server.get("account_store")
        if isinstance(account_store, dict):
            if "provider" in account_store:
                legacy.append("server.account_store.provider")
            params = account_store.get("params")
            if isinstance(params, dict):
                legacy.extend(
                    f"server.account_store.params.{name}"
                    for name in sorted(
                        params.keys() - {"read_only", "watch_enabled", "watch_interval_seconds"}
                    )
                )
    if legacy:
        raise ValueError(
            f"Legacy metadata store configuration ({', '.join(legacy)}) is no longer supported; "
            "remove these entries and configure storage.meta_store instead"
        )


class HTTPMetaStoreParams(HTTPConnectionConfig):
    """The public HTTP configuration shared by the four metadata stores."""

    encryption_key: SecretStr

    @field_validator("encryption_key")
    @classmethod
    def validate_encryption_key(cls, value: SecretStr) -> SecretStr:
        decode_store_key(value, "encryption_key", altchars=b"-_")
        return value


class SQLiteMetaStoreParams(BaseModel):
    """Shared settings for the existing local SQLite stores."""

    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)

    encryption_key: SecretStr
    busy_timeout_ms: int = Field(default=5000, strict=True, gt=0)

    @field_validator("encryption_key")
    @classmethod
    def validate_encryption_key(cls, value: SecretStr) -> SecretStr:
        decode_store_key(value, "encryption_key", altchars=b"-_")
        return value

    def store_params(self, domain: str, workspace: str) -> dict[str, Any]:
        defaults = {
            "account": "_system/accounts.db",
            "task": "task_store/tasks.db",
            "watch": "_system/watch/watch.db",
            "compile": "compile_store/compile.db",
        }
        params = {
            "path": str(Path(workspace).expanduser().resolve() / defaults[domain]),
            "busy_timeout_ms": self.busy_timeout_ms,
        }
        if domain == "watch":
            params["credential_encryption_key"] = self.encryption_key.get_secret_value()
        return params


class SQLMetaStoreParams(BaseModel):
    """Shared SQL connection settings with existing per-store options."""

    model_config = ConfigDict(extra="allow", hide_input_in_errors=True)

    user: str = Field(min_length=1)
    database: str = Field(min_length=1)
    password: SecretStr | None = None
    encryption_key: SecretStr
    port: int | None = Field(default=None, strict=True, ge=1, le=65535)
    maxsize: int = Field(default=10, strict=True, gt=0)
    connect_timeout: int = Field(default=10, strict=True, gt=0)
    account: dict[str, Any] = Field(default_factory=dict, repr=False)
    task: dict[str, Any] = Field(default_factory=dict)
    watch: dict[str, Any] = Field(default_factory=dict, repr=False)
    compile: dict[str, Any] = Field(default_factory=dict)

    @field_validator("encryption_key")
    @classmethod
    def validate_encryption_key(cls, value: SecretStr) -> SecretStr:
        decode_store_key(value, "encryption_key", altchars=b"-_")
        return value

    @field_validator("account", "task", "watch", "compile")
    @classmethod
    def validate_store_options(cls, value: dict[str, Any], info: ValidationInfo) -> dict[str, Any]:
        assert info.field_name is not None
        allowed = {
            "account": {
                "credential_storage",
                "credential_encryption_key",
                "credential_lookup_key",
                "maintenance_batch_size",
                "maintenance_concurrency",
            },
            "task": {"table"},
            "watch": {"table"},
            "compile": {"table"},
        }
        unknown = value.keys() - allowed[info.field_name]
        if unknown:
            raise ValueError(
                f"Unknown {info.field_name} store parameters: {', '.join(sorted(unknown))}"
            )
        value = dict(value)
        for name in ("credential_encryption_key", "credential_lookup_key"):
            if name in value:
                if not isinstance(value[name], (str, SecretStr)):
                    raise ValueError(f"{name} must be base64-encoded 32 bytes")
                key = value[name] if isinstance(value[name], SecretStr) else SecretStr(value[name])
                decode_store_key(key, name, altchars=b"-_")
                value[name] = key
        return value

    def connection_params(self) -> dict[str, Any]:
        params = self.model_dump(
            exclude={"encryption_key", "account", "task", "watch", "compile", "password", "port"},
        )
        if self.password is not None:
            params["password"] = self.password.get_secret_value()
        if self.port is not None:
            params["port"] = self.port
        return params

    def store_params(self, domain: str) -> dict[str, Any]:
        params = self.connection_params()
        params.update(getattr(self, domain))
        if domain == "watch":
            params["credential_encryption_key"] = self.encryption_key.get_secret_value()
        return {
            name: value.get_secret_value() if isinstance(value, SecretStr) else value
            for name, value in params.items()
        }


class MetaStoreConfig(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)

    provider: str
    params: dict[str, Any] = Field(default_factory=dict, validate_default=True, repr=False)

    @field_validator("provider")
    @classmethod
    def validate_provider(cls, value: str) -> str:
        provider = value.strip().lower()
        if provider not in {"http", "sqlite", "file", "mysql", "postgres"}:
            raise ValueError(
                "meta_store.provider must be 'http', 'sqlite', 'file', 'mysql' or 'postgres'"
            )
        return provider

    @field_validator("params")
    @classmethod
    def validate_params(cls, value: dict[str, Any], info: ValidationInfo) -> dict[str, Any]:
        if info.data.get("provider") == "http":
            # Keep the provider-owned dict while preserving SecretStr in config dumps.
            return HTTPMetaStoreParams.model_validate(value).model_dump()
        if info.data.get("provider") == "sqlite":
            return SQLiteMetaStoreParams.model_validate(value).model_dump()
        if info.data.get("provider") in {"mysql", "postgres"}:
            if info.data["provider"] == "postgres":
                value = {"maxsize": 32, **value}
            params = SQLMetaStoreParams.model_validate(value)
            if info.data["provider"] == "mysql":
                from openviking.storage.mysql_config import mysql_connection_options

                mysql_connection_options(params.connection_params())
            else:
                from openviking.storage.postgres_config import postgres_connection_options

                postgres_connection_options(params.connection_params())
            return params.model_dump(exclude_none=True)
        if info.data.get("provider") == "file":
            if value:
                raise ValueError("storage.meta_store.provider='file' does not accept params")
            logger.error(
                "storage.meta_store.provider='file' is deprecated and will be removed "
                "in a future version; migrate File metadata and choose another backend"
            )
        return value

    def store_params(self, domain: str, workspace: str) -> dict[str, Any]:
        if self.provider in {"mysql", "postgres"}:
            return SQLMetaStoreParams.model_validate(self.params).store_params(domain)
        return SQLiteMetaStoreParams.model_validate(self.params).store_params(domain, workspace)
