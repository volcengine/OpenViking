# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Public configuration for the shared metadata store."""

from pathlib import Path
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, SecretStr, ValidationInfo, field_validator

from openviking_cli.utils.logger import get_logger

from .http_store_config import HTTPConnectionConfig, decode_store_key

logger = get_logger(__name__)


def warn_legacy_stores(*paths: str) -> None:
    """Log field names only. Store parameters can contain credentials."""
    logger.warning(
        "Deprecated metadata store configuration (%s) will be removed in the next version. "
        "Migrate to storage.meta_store before upgrading.",
        ", ".join(paths),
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


class MetaStoreConfig(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)

    provider: str
    params: dict[str, Any] = Field(default_factory=dict, validate_default=True, repr=False)

    @field_validator("provider")
    @classmethod
    def validate_provider(cls, value: str) -> str:
        provider = value.strip().lower()
        if provider not in {"file", "http", "sqlite"}:
            raise ValueError("meta_store.provider must be 'file', 'http' or 'sqlite'")
        return provider

    @field_validator("params")
    @classmethod
    def validate_params(cls, value: dict[str, Any], info: ValidationInfo) -> dict[str, Any]:
        if info.data.get("provider") == "file" and value:
            raise ValueError("storage.meta_store.provider='file' does not accept params")
        if info.data.get("provider") == "http":
            # Keep the provider-owned dict while preserving SecretStr in config dumps.
            return HTTPMetaStoreParams.model_validate(value).model_dump()
        if info.data.get("provider") == "sqlite":
            return SQLiteMetaStoreParams.model_validate(value).model_dump()
        return value

    def sqlite_store_params(self, domain: str, workspace: str) -> dict[str, Any]:
        return SQLiteMetaStoreParams.model_validate(self.params).store_params(domain, workspace)

    def resolve_account_store(self, account: dict[str, Any], workspace: str) -> dict[str, Any]:
        """Keep server policy separate from the backend selected by storage.meta_store."""
        if not isinstance(account, dict) or account.keys() - {
            "bootstrap_default_account",
            "params",
        }:
            raise ValueError(
                "storage.meta_store allows only account policy in server.account_store"
            )
        params = account.get("params", {})
        allowed = {"read_only"}
        if self.provider == "file":
            allowed.update({"watch_enabled", "watch_interval_seconds"})
        if not isinstance(params, dict) or params.keys() - allowed:
            raise ValueError(
                f"storage.meta_store allows only {', '.join(sorted(allowed))} "
                "in server.account_store.params"
            )
        if self.provider == "http":
            connection = dict(self.params)
            connection["credential_encryption_key"] = connection.pop("encryption_key")
            params = {**params, **connection}
        elif self.provider == "sqlite":
            if params.get("read_only", False) is not False:
                raise ValueError("SQLite meta storage does not support account read_only")
            params = self.sqlite_store_params("account", workspace)
        return {**account, "provider": self.provider, "params": params}
