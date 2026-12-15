# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Public configuration for the shared metadata store."""

from typing import Any

from pydantic import BaseModel, ConfigDict, Field, SecretStr, ValidationInfo, field_validator

from .http_store_config import HTTPConnectionConfig, decode_store_key


class HTTPMetaStoreParams(HTTPConnectionConfig):
    """The public HTTP configuration shared by the four metadata stores."""

    encryption_key: SecretStr

    @field_validator("encryption_key")
    @classmethod
    def validate_encryption_key(cls, value: SecretStr) -> SecretStr:
        decode_store_key(value, "encryption_key", altchars=b"-_")
        return value


class MetaStoreConfig(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)

    provider: str
    params: dict[str, Any] = Field(repr=False)

    @field_validator("provider")
    @classmethod
    def validate_provider(cls, value: str) -> str:
        provider = value.strip().lower()
        if provider != "http":
            raise ValueError("meta_store.provider must be 'http'")
        return provider

    @field_validator("params")
    @classmethod
    def validate_params(cls, value: dict[str, Any], info: ValidationInfo) -> dict[str, Any]:
        if info.data.get("provider") == "http":
            # Keep the provider-owned dict while preserving SecretStr in config dumps.
            return HTTPMetaStoreParams.model_validate(value).model_dump()
        return value
