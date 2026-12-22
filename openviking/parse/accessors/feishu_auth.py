# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Host-injected application authentication for Feishu SDK operations."""

import os
from dataclasses import dataclass, field
from typing import Any, Callable, Optional


@dataclass(frozen=True)
class FeishuClientAssertionBinding:
    provider: Any = field(repr=False)
    cache_identity: str


_provider_factory: Optional[Callable[[str], Optional[FeishuClientAssertionBinding]]] = None


def set_feishu_client_assertion_provider_factory(
    factory: Optional[Callable[[str], Optional[FeishuClientAssertionBinding]]],
) -> None:
    """Install a host's provider factory; standalone Core has no provider."""
    global _provider_factory
    _provider_factory = factory


@dataclass(frozen=True)
class FeishuAppCredentials:
    app_id: str
    app_secret: str = field(repr=False)
    domain: str
    request_timeout: float
    oauth_base_url: Optional[str] = None
    client_assertion_binding: Optional[FeishuClientAssertionBinding] = field(
        default=None, repr=False
    )

    @property
    def auth_source(self) -> str:
        return "client_assertion" if self.client_assertion_binding else "app_secret"

    @property
    def cache_identity(self) -> str:
        binding = self.client_assertion_binding
        return "\0".join(
            (self.auth_source, self.oauth_base_url or "", binding.cache_identity if binding else "")
        )


def configured_feishu_app_ids(config) -> tuple[str, ...]:
    """Return server-controlled identities, including the environment fallback."""
    from openviking_cli.utils.config.parser_config import normalize_feishu_app_id

    value = normalize_feishu_app_id(config.app_id)
    if value:
        return tuple(value) if isinstance(value, list) else (value,)
    fallback = os.getenv("FEISHU_APP_ID", "").strip()
    return (fallback,) if fallback else ()


def resolve_feishu_app_credentials(
    *,
    config,
    app_id: Optional[str] = None,
    app_secret: Optional[str] = None,
    auth_source: Optional[str] = None,
) -> FeishuAppCredentials:
    """Select one credential group without combining request/default secrets."""
    if config is None:
        raise ValueError("Feishu credentials require explicit account configuration")
    supplied = app_id is not None or app_secret is not None
    if supplied:
        resolved_id = app_id.strip() if isinstance(app_id, str) else ""
        secret = app_secret.strip() if isinstance(app_secret, str) else ""
        if not resolved_id:
            raise ValueError("Feishu request app_id must be a non-empty string")
        if app_secret is not None and not secret:
            raise ValueError("Feishu request app_secret must be a non-empty string")
    else:
        configured_ids = configured_feishu_app_ids(config)
        resolved_id = configured_ids[0] if configured_ids else ""
        secret = (config.app_secret or os.getenv("FEISHU_APP_SECRET", "")).strip()
    if not resolved_id:
        raise ValueError("Feishu credentials not configured: an app_id is required")
    if auth_source not in (None, "app_secret", "client_assertion"):
        raise ValueError("Unsupported Feishu application authentication source")
    binding = None
    if not secret or auth_source == "client_assertion":
        if auth_source == "app_secret":
            raise ValueError("Stored Feishu app_secret is missing")
        try:
            binding = _provider_factory(resolved_id) if _provider_factory else None
        except Exception:
            raise ValueError("Feishu Client Assertion provider could not be initialized") from None
        if binding is None:
            raise ValueError("Feishu Client Assertion provider is not available for this app_id")
        if not binding.cache_identity or not callable(
            getattr(binding.provider, "retrieve_token", None)
        ):
            raise ValueError("Feishu Client Assertion provider returned an invalid binding")
        secret = ""
    return FeishuAppCredentials(
        app_id=resolved_id,
        app_secret=secret,
        domain=config.domain,
        request_timeout=float(config.request_timeout),
        oauth_base_url=getattr(config, "oauth_base_url", None),
        client_assertion_binding=binding,
    )


def feishu_sdk_config(credentials: FeishuAppCredentials):
    from lark_oapi.core.model import Config

    config = Config()
    config.app_id = credentials.app_id
    config.app_secret = credentials.app_secret
    config.domain = credentials.domain
    config.timeout = credentials.request_timeout
    config.oauth_base_url = credentials.oauth_base_url
    if credentials.client_assertion_binding:
        config.client_assertion_provider = credentials.client_assertion_binding.provider
    return config


def application_auth_state(credentials: FeishuAppCredentials) -> dict:
    state = {
        "provider": "feishu_application",
        "app_id": credentials.app_id,
        "auth_source": credentials.auth_source,
    }
    if credentials.auth_source == "app_secret":
        state["app_secret"] = credentials.app_secret
    return state


def application_auth_state_for_request(*, config, app_id: Optional[str] = None) -> dict | None:
    """Return private auth state only when this request uses Client Assertion."""
    try:
        credentials = resolve_feishu_app_credentials(config=config, app_id=app_id)
    except ValueError:
        if app_id is not None:
            raise
        return None
    return application_auth_state(credentials) if credentials.client_assertion_binding else None


def application_auth_args(state: dict) -> dict:
    app_id = state.get("app_id")
    if not isinstance(app_id, str) or not app_id.strip():
        raise ValueError("Stored Feishu application identity is invalid")
    result = {"feishu_app_id": app_id.strip()}
    if state.get("auth_source") == "app_secret":
        secret = state.get("app_secret")
        if not isinstance(secret, str) or not secret.strip():
            raise ValueError("Stored Feishu application secret is missing")
        result["feishu_app_secret"] = secret.strip()
    elif state.get("auth_source") != "client_assertion":
        raise ValueError("Stored Feishu application authentication source is invalid")
    return result


def get_feishu_tenant_token(credentials: FeishuAppCredentials, cache) -> str:
    from lark_oapi.core.token import TokenManager

    with (
        cache.sdk_scope(
            app_id=credentials.app_id,
            app_secret=credentials.app_secret,
            domain=credentials.domain,
            auth_identity=credentials.cache_identity,
        ),
        cache.token_refresh_scope(),
    ):
        try:
            token = TokenManager.get_self_tenant_token(feishu_sdk_config(credentials))
        except Exception:
            # SDK/provider errors may include upstream credential material.
            raise ValueError("Failed to obtain Feishu tenant token") from None
    if not isinstance(token, str) or not token.strip():
        raise ValueError("Feishu tenant token response is empty")
    return token.strip()
