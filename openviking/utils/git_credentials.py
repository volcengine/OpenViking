# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Trusted Git credential providers; request state contains references only."""

from __future__ import annotations

import asyncio
import re
from dataclasses import dataclass
from typing import Protocol

from openviking.utils.git_auth import (
    GIT_AUTH_FAILED,
    GitHttpAuthConfig,
    parse_git_http_auth_config,
    reject_git_http_userinfo,
)
from openviking_cli.exceptions import InvalidArgumentError, OpenVikingError


@dataclass(frozen=True)
class GitAuthReference:
    provider: str
    credential_id: str

    def __post_init__(self) -> None:
        if not isinstance(self.provider, str) or not re.fullmatch(
            r"[a-z][a-z0-9_-]*", self.provider
        ):
            raise InvalidArgumentError("Git credential provider must be a non-empty identifier.")
        if (
            not isinstance(self.credential_id, str)
            or not self.credential_id.strip()
            or any(ord(char) < 32 or ord(char) == 127 for char in self.credential_id)
        ):
            raise InvalidArgumentError(
                "Git credential_id must be a non-empty string without control characters."
            )

    def to_dict(self) -> dict[str, str]:
        return {"provider": self.provider, "credential_id": self.credential_id}


class GitCredentialProvider(Protocol):
    def normalize_source(self, reference: GitAuthReference, source: str) -> str: ...

    async def resolve(self, reference: GitAuthReference, repo_url: str) -> GitHttpAuthConfig: ...


_PROVIDERS: dict[str, GitCredentialProvider] = {}


def register_git_credential_provider(name: str, provider: GitCredentialProvider) -> None:
    """Register a trusted implementation at process startup, never per request."""
    GitAuthReference(name, "registration")
    _PROVIDERS[name] = provider


def _provider(reference: GitAuthReference) -> GitCredentialProvider:
    provider = _PROVIDERS.get(reference.provider)
    if provider is None:
        raise OpenVikingError("Git credential provider is not registered.", code=GIT_AUTH_FAILED)
    return provider


def parse_git_auth_reference(value: object) -> GitAuthReference | None:
    if not isinstance(value, dict) or not {"provider", "credential_id"}.intersection(value):
        return None
    if set(value) != {"provider", "credential_id"}:
        raise InvalidArgumentError(
            "Git credential references require only provider and credential_id."
        )
    return GitAuthReference(**value)


def parse_git_auth_config(
    value: object, repo_url: str
) -> GitHttpAuthConfig | GitAuthReference | None:
    return parse_git_auth_reference(value) or parse_git_http_auth_config(value, repo_url)


def normalize_git_auth_source(reference: GitAuthReference, source: str) -> str:
    normalized = _provider(reference).normalize_source(reference, source)
    reject_git_http_userinfo(normalized)
    if not normalized.startswith("https://"):
        raise InvalidArgumentError("Git credential providers require an HTTPS repository URL.")
    return normalized


async def resolve_git_auth(
    config: GitHttpAuthConfig | GitAuthReference | None, repo_url: str
) -> GitHttpAuthConfig | None:
    if not isinstance(config, GitAuthReference):
        return config
    provider = _provider(config)
    try:
        normalized = normalize_git_auth_source(config, repo_url)
        if normalized != repo_url:
            raise InvalidArgumentError("Git credential source must be normalized before execution.")
        resolved = await asyncio.wait_for(provider.resolve(config, repo_url), timeout=10.0)
        if not isinstance(resolved, GitHttpAuthConfig):
            raise ValueError("Invalid credentials")
        if any(ord(char) < 32 or ord(char) == 127 for char in resolved.username + resolved.token):
            raise ValueError("Invalid credentials")
        return parse_git_http_auth_config(
            {"username": resolved.username, "token": resolved.token}, repo_url
        )
    except Exception:
        # Provider/SDK errors may contain credentials or raw responses.
        raise OpenVikingError("Git credential resolution failed.", code=GIT_AUTH_FAILED) from None
