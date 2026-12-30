# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""OIDC (OpenID Connect) authentication plugin configuration."""

from __future__ import annotations

from typing import Annotated, List, Literal, Optional

from pydantic import BaseModel, Field, field_validator, model_validator

from openviking.server.auth.identity_mapping import IdentityMappingConfig


class OIDCConfig(BaseModel):
    """OIDC authentication plugin configuration."""

    # Basic OIDC configuration
    issuer: str
    client_id: Optional[str] = None
    client_secret: Optional[str] = None
    # Token validation
    audience: Optional[str] = None
    allowed_client_ids: Optional[List[Annotated[str, Field(pattern=r"^\S+$")]]] = Field(
        default=None, min_length=1
    )
    # JWKS configuration (auto-discovery from .well-known/openid-configuration if not set)
    jwks_uri: Optional[str] = None
    # Token location
    token_location: Literal["header", "query"] = "header"
    token_header_name: str = "Authorization"
    token_header_prefix: str = "Bearer "
    # Identity mapping
    identity: IdentityMappingConfig = Field(default_factory=IdentityMappingConfig)
    groups_claim: Optional[str] = Field(default=None, pattern=r"^\S+$")

    @model_validator(mode="after")
    def validate_allowed_clients(self) -> OIDCConfig:
        """Cross-client tokens must target a dedicated API audience."""
        if self.allowed_client_ids is not None:
            if not self.audience or self.audience.strip() != self.audience:
                raise ValueError("allowed_client_ids requires an explicit API audience")
            if self.audience in self.allowed_client_ids:
                raise ValueError("API audience must be distinct from allowed_client_ids")
        return self

    @field_validator("issuer")
    @classmethod
    def validate_issuer(cls, v: str) -> str:
        """Validate issuer URL."""
        # Preserve the exact issuer for token validation. Discovery URL
        # construction handles any trailing slash separately.
        if not v.rstrip("/"):
            raise ValueError("issuer cannot be empty")
        return v
