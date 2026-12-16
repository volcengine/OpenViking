# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Public configuration for the shared metadata store."""

from pathlib import Path
from typing import Any

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    SecretStr,
    ValidationInfo,
    field_validator,
    model_validator,
)

from .http_store_config import HTTPConnectionConfig, decode_store_key


class HTTPMetaStoreParams(HTTPConnectionConfig):
    """The public HTTP configuration shared by the four metadata stores."""

    encryption_key: SecretStr

    @field_validator("encryption_key")
    @classmethod
    def validate_encryption_key(cls, value: SecretStr) -> SecretStr:
        decode_store_key(value, "encryption_key", altchars=b"-_")
        return value


class SQLiteMetaStoreParams(BaseModel):
    """Common local settings with overrides for the existing SQLite stores."""

    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)

    directory: str | None = None
    busy_timeout_ms: int = Field(default=5000, strict=True, gt=0)
    account: dict[str, Any] = Field(default_factory=dict, repr=False)
    task: dict[str, Any] = Field(default_factory=dict)
    watch: dict[str, Any] = Field(default_factory=dict, repr=False)
    compile: dict[str, Any] = Field(default_factory=dict)

    @field_validator("directory")
    @classmethod
    def validate_directory(cls, value: str | None) -> str | None:
        if value is not None and (not value.strip() or not Path(value).is_absolute()):
            raise ValueError("directory must be an absolute local path")
        return value

    @field_validator("account", "task", "watch", "compile")
    @classmethod
    def validate_store_params(cls, value: dict[str, Any], info: ValidationInfo) -> dict[str, Any]:
        allowed = {"path", "busy_timeout_ms"}
        if info.field_name != "watch":
            allowed.add("maxsize")
        if info.field_name in {"task", "watch", "compile"}:
            allowed.add("table")
        if info.field_name == "account":
            allowed.update(
                {
                    "credential_storage",
                    "credential_encryption_key",
                    "credential_lookup_key",
                    "maintenance_batch_size",
                    "maintenance_concurrency",
                }
            )
        elif info.field_name == "watch":
            allowed.add("credential_encryption_key")
        unknown = value.keys() - allowed
        if unknown:
            raise ValueError(
                f"Unknown SQLite {info.field_name} parameters: {', '.join(sorted(unknown))}"
            )
        value = dict(value)
        if "path" in value:
            path = value["path"]
            if not isinstance(path, str) or not path.strip() or not Path(path).is_absolute():
                raise ValueError("path must be an absolute local path")
        for name in (
            "busy_timeout_ms",
            "maxsize",
            "maintenance_batch_size",
            "maintenance_concurrency",
        ):
            if name in value and (type(value[name]) is not int or value[name] <= 0):
                raise ValueError(f"{name} must be a positive integer")
        for name in ("credential_encryption_key", "credential_lookup_key"):
            if name in value:
                key = value[name]
                if not isinstance(key, (str, SecretStr)):
                    raise ValueError(f"{name} must be base64-encoded 32 bytes")
                key = key if isinstance(key, SecretStr) else SecretStr(key)
                decode_store_key(key, name, altchars=b"-_")
                value[name] = key
        return value

    @model_validator(mode="after")
    def validate_credentials(self) -> "SQLiteMetaStoreParams":
        if "credential_encryption_key" not in self.watch:
            raise ValueError("watch.credential_encryption_key is required")
        storage = self.account.get("credential_storage", "hash")
        if storage not in ("hash", "encrypted"):
            raise ValueError("account.credential_storage must be 'hash' or 'encrypted'")
        if storage == "encrypted" and "credential_encryption_key" not in self.account:
            raise ValueError("encrypted account storage requires account.credential_encryption_key")
        return self

    def store_params(self, domain: str, workspace: str) -> dict[str, Any]:
        defaults = {
            "account": "_system/accounts.db",
            "task": "task_store/tasks.db",
            "watch": "_system/watch/watch.db",
            "compile": "compile_store/compile.db",
        }
        params = dict(getattr(self, domain))
        params.setdefault(
            "path", str(Path(self.directory or workspace).expanduser().resolve() / defaults[domain])
        )
        params.setdefault("busy_timeout_ms", self.busy_timeout_ms)
        return {
            name: value.get_secret_value() if isinstance(value, SecretStr) else value
            for name, value in params.items()
        }


class MetaStoreConfig(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)

    provider: str
    params: dict[str, Any] = Field(repr=False)

    @field_validator("provider")
    @classmethod
    def validate_provider(cls, value: str) -> str:
        provider = value.strip().lower()
        if provider not in {"http", "sqlite"}:
            raise ValueError("meta_store.provider must be 'http' or 'sqlite'")
        return provider

    @field_validator("params")
    @classmethod
    def validate_params(cls, value: dict[str, Any], info: ValidationInfo) -> dict[str, Any]:
        if info.data.get("provider") == "http":
            # Keep the provider-owned dict while preserving SecretStr in config dumps.
            return HTTPMetaStoreParams.model_validate(value).model_dump()
        if info.data.get("provider") == "sqlite":
            return SQLiteMetaStoreParams.model_validate(value).model_dump()
        return value

    def sqlite_store_params(self, domain: str, workspace: str) -> dict[str, Any]:
        return SQLiteMetaStoreParams.model_validate(self.params).store_params(domain, workspace)
