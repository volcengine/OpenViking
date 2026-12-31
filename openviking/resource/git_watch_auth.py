# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Private authentication state for watched HTTPS Git repositories."""

from __future__ import annotations

from typing import Any, Dict, Optional

from openviking.utils.git_auth import GitHttpAuthConfig, parse_git_http_auth_config
from openviking.utils.git_credentials import GitAuthReference, parse_git_auth_config
from openviking_cli.exceptions import InvalidArgumentError

GIT_HTTP_AUTH_PROVIDER = "git_http_basic"
GIT_REFERENCE_AUTH_PROVIDER = "git_credential_reference"


def create_git_http_auth_state(
    config: GitHttpAuthConfig | GitAuthReference,
    repo_url: str,
) -> Dict[str, Any]:
    """Create private, repository-bound auth state for a Git watch task."""
    if isinstance(config, GitAuthReference):
        return {
            "provider": GIT_REFERENCE_AUTH_PROVIDER,
            "reference": config.to_dict(),
            "repo_url": repo_url.strip(),
        }
    return {
        "provider": GIT_HTTP_AUTH_PROVIDER,
        "username": config.username,
        "token": config.token,
        "repo_url": repo_url.strip(),
    }


def is_git_http_auth_state(auth_state: Optional[Dict[str, Any]]) -> bool:
    return isinstance(auth_state, dict) and auth_state.get("provider") in {
        GIT_HTTP_AUTH_PROVIDER,
        GIT_REFERENCE_AUTH_PROVIDER,
    }


def git_http_auth_config_from_state(
    auth_state: Dict[str, Any],
    repo_url: str,
) -> Dict[str, str]:
    """Restore request-local Git auth after validating its repository binding."""
    bound_repo_url = auth_state.get("repo_url")
    if not isinstance(bound_repo_url, str) or bound_repo_url.strip() != repo_url.strip():
        raise InvalidArgumentError(
            "Stored Git watch credentials do not match the watched repository."
        )

    if auth_state.get("provider") == GIT_REFERENCE_AUTH_PROVIDER:
        reference = parse_git_auth_config(auth_state.get("reference"), repo_url)
        if not isinstance(reference, GitAuthReference):
            raise InvalidArgumentError("Stored Git credential reference is invalid.")
        return reference.to_dict()

    config = parse_git_http_auth_config(
        {
            "username": auth_state.get("username"),
            "token": auth_state.get("token"),
        },
        repo_url,
    )
    if config is None:  # pragma: no cover - the mapping above is never None
        raise InvalidArgumentError("Stored Git watch credentials are invalid.")
    return {"username": config.username, "token": config.token}
