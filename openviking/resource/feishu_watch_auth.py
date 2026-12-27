# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Feishu user-token state for watch tasks."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, replace
from datetime import datetime, timedelta, timezone
from functools import cached_property
from typing import TYPE_CHECKING, Any, Dict, Optional
from urllib.parse import urlparse

import httpx

from openviking.parse.accessors.feishu_auth import (
    FeishuAppCredentials,
    get_feishu_tenant_token,
    resolve_feishu_app_credentials,
)
from openviking_cli.utils.config.parser_config import FeishuConfig

if TYPE_CHECKING:
    from lark_oapi.core.cache import ICache

    from openviking.parse.accessors.feishu_token import FeishuTenantTokenCache

FEISHU_AUTH_PROVIDER = "feishu"
FEISHU_ACCESS_TOKEN_ARG = "feishu_access_token"
FEISHU_REFRESH_TOKEN_ARG = "feishu_refresh_token"
FEISHU_APP_ID_ARG = "feishu_app_id"
FEISHU_APP_SECRET_ARG = "feishu_app_secret"
FEISHU_REFRESH_GRANT_TYPE = "refresh_token"
FEISHU_REFRESH_SKEW = timedelta(minutes=5)
FEISHU_OAUTH_TOKEN_URL = "https://accounts.feishu.cn/oauth/v3/token"
LARK_OAUTH_TOKEN_URL = "https://accounts.larksuite.com/oauth/v3/token"


@dataclass(frozen=True)
class FeishuRefreshedToken:
    access_token: str
    refresh_token: str
    expires_in: int


class FeishuTokenRefreshError(Exception):
    """Raised when a Feishu user token refresh fails."""

    def __init__(self, message: str, *, permanent: bool = False):
        super().__init__(message)
        self.permanent = permanent


class FeishuTenantTokenError(Exception):
    """Raised when an app credential cannot produce a tenant token."""


def load_feishu_app_credentials(
    *,
    config=None,
    app_id: Optional[str] = None,
    app_secret: Optional[str] = None,
    auth_source: Optional[str] = None,
) -> FeishuAppCredentials:
    """Load Feishu app credentials from OpenViking config or environment."""
    return resolve_feishu_app_credentials(
        config=config, app_id=app_id, app_secret=app_secret, auth_source=auth_source
    )


def create_feishu_auth_state(
    access_token: str,
    refresh_token: str,
    app_credentials: Optional[FeishuAppCredentials] = None,
    *,
    persist_app_secret: bool = True,
) -> Dict[str, Any]:
    """Create the private watch auth state for Feishu user-token watch tasks."""
    state = {
        "provider": FEISHU_AUTH_PROVIDER,
        "access_token": access_token,
        "refresh_token": refresh_token,
        "expires_at": None,
    }
    if app_credentials is not None:
        state["app_id"] = app_credentials.app_id
        if app_credentials.client_assertion_binding:
            state["app_auth_source"] = "client_assertion"
        elif persist_app_secret:
            state["app_secret"] = app_credentials.app_secret
    return state


def is_feishu_auth_state(auth_state: Optional[Dict[str, Any]]) -> bool:
    return isinstance(auth_state, dict) and auth_state.get("provider") == FEISHU_AUTH_PROVIDER


def feishu_config_from_auth_state(
    auth_state: Dict[str, Any], current: FeishuConfig
) -> FeishuConfig:
    """Bind a watch execution to the app identity stored at creation.

    Non-identity parsing options keep their current account values. Legacy
    states without a complete app identity retain current-account fallback.
    """
    update: Dict[str, Any] = {}
    for key in ("app_id", "app_secret"):
        value = auth_state.get(key)
        if value is not None:
            update[key] = value
    return replace(current, **update)


def feishu_auth_state_needs_refresh(
    auth_state: Dict[str, Any],
    *,
    now: Optional[datetime] = None,
) -> bool:
    expires_at = auth_state.get("expires_at")
    if not expires_at:
        return True

    parsed = _parse_expires_at(expires_at)
    if parsed is None:
        return True

    current = now or datetime.now(timezone.utc)
    if current.tzinfo is None:
        current = current.replace(tzinfo=timezone.utc)
    return parsed <= current + FEISHU_REFRESH_SKEW


def apply_feishu_refreshed_token(
    auth_state: Dict[str, Any],
    refreshed: FeishuRefreshedToken,
    *,
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    current = now or datetime.now(timezone.utc)
    if current.tzinfo is None:
        current = current.replace(tzinfo=timezone.utc)
    expires_at = current + timedelta(seconds=max(0, int(refreshed.expires_in)))
    return {
        **auth_state,
        "provider": FEISHU_AUTH_PROVIDER,
        "access_token": refreshed.access_token,
        "refresh_token": refreshed.refresh_token,
        "expires_at": expires_at.isoformat(),
    }


class FeishuOAuthClient:
    """Small wrapper around Feishu/Lark user and tenant token operations."""

    def __init__(
        self,
        credentials: FeishuAppCredentials,
        *,
        tenant_token_cache: ICache | None = None,
    ):
        self._credentials = credentials
        self._cache_backend = tenant_token_cache
        self._client = None

    @cached_property
    def _tenant_token_cache(self) -> FeishuTenantTokenCache:
        from openviking.parse.accessors.feishu_token import resolve_feishu_tenant_token_cache

        return resolve_feishu_tenant_token_cache(self._cache_backend)

    @classmethod
    def from_config(
        cls,
        config,
        *,
        tenant_token_cache: ICache | None = None,
        app_id: Optional[str] = None,
        app_secret: Optional[str] = None,
        auth_source: Optional[str] = None,
    ) -> "FeishuOAuthClient":
        return cls(
            load_feishu_app_credentials(
                config=config, app_id=app_id, app_secret=app_secret, auth_source=auth_source
            ),
            tenant_token_cache=tenant_token_cache,
        )

    @classmethod
    def from_auth_state(
        cls,
        auth_state: Dict[str, Any],
        *,
        config,
        tenant_token_cache: ICache | None = None,
    ) -> "FeishuOAuthClient":
        try:
            bound = feishu_config_from_auth_state(auth_state, config)
            if auth_state.get("app_auth_source") == "client_assertion":
                credentials = load_feishu_app_credentials(
                    config=bound, app_id=auth_state.get("app_id"), auth_source="client_assertion"
                )
            else:
                stored_secret = auth_state.get("app_secret")
                if stored_secret is not None and (
                    not isinstance(stored_secret, str) or not stored_secret.strip()
                ):
                    raise ValueError("Stored Feishu app_secret is invalid")
                credentials = load_feishu_app_credentials(config=bound)
        except ValueError as exc:
            raise FeishuTokenRefreshError(
                "Feishu app credentials in watch task are invalid.",
                permanent=True,
            ) from exc
        return cls(credentials, tenant_token_cache=tenant_token_cache)

    async def get_tenant_access_token(self) -> str:
        return await asyncio.to_thread(self._get_tenant_access_token_sync)

    def _get_tenant_access_token_sync(self) -> str:
        try:
            return get_feishu_tenant_token(self._credentials, self._tenant_token_cache)
        except Exception as exc:
            raise FeishuTenantTokenError("Failed to obtain Feishu tenant token.") from exc

    async def refresh_user_access_token(self, refresh_token: str) -> FeishuRefreshedToken:
        if not isinstance(refresh_token, str) or not refresh_token.strip():
            raise FeishuTokenRefreshError(
                "Feishu refresh token is missing for watch task.",
                permanent=True,
            )
        return await asyncio.to_thread(self._refresh_user_access_token_sync, refresh_token.strip())

    def _refresh_user_access_token_sync(self, refresh_token: str) -> FeishuRefreshedToken:
        if self._credentials.client_assertion_binding:
            try:
                response = self._get_client().access_token.refresh(refresh_token=refresh_token)
                if (
                    not response.access_token
                    or not response.refresh_token
                    or int(response.expires_in) <= 0
                ):
                    raise ValueError("Incomplete Feishu refresh response")
                return FeishuRefreshedToken(
                    response.access_token, response.refresh_token, int(response.expires_in)
                )
            except Exception as exc:
                from lark_oapi.core.exception import AccessTokenException

                permanent = isinstance(exc, AccessTokenException) and _is_permanent_refresh_error(
                    exc.code, f"{exc.error} {exc.error_description}"
                )
                raise FeishuTokenRefreshError(
                    "Failed to refresh Feishu user token using Client Assertion.",
                    permanent=permanent,
                ) from exc
        if refresh_token.count(".") != 2:
            return self._refresh_legacy_user_access_token_sync(refresh_token)

        try:
            response = httpx.post(
                (
                    self._credentials.oauth_base_url.rstrip("/") + "/oauth/v3/token"
                    if self._credentials.oauth_base_url
                    else (
                        LARK_OAUTH_TOKEN_URL
                        if (urlparse(self._credentials.domain).hostname or "").lower()
                        == "open.larksuite.com"
                        else FEISHU_OAUTH_TOKEN_URL
                    )
                ),
                data={
                    "grant_type": FEISHU_REFRESH_GRANT_TYPE,
                    "client_id": self._credentials.app_id,
                    "client_secret": self._credentials.app_secret,
                    "refresh_token": refresh_token,
                },
                timeout=self._credentials.request_timeout,
            )
            payload = response.json()
        except Exception as exc:
            raise FeishuTokenRefreshError(
                f"Failed to refresh Feishu user token: {exc}",
                permanent=False,
            ) from exc

        if not isinstance(payload, dict):
            raise FeishuTokenRefreshError(
                "Feishu user token refresh response is not an object.",
                permanent=False,
            )

        code = payload.get("code")
        if response.status_code >= 400 or payload.get("error") or code not in (None, 0):
            error = payload.get("error")
            msg = str(
                payload.get("error_description")
                or payload.get("msg")
                or payload.get("message")
                or error
                or f"HTTP {response.status_code}"
            )
            raise FeishuTokenRefreshError(
                f"Feishu user token refresh failed: code={code}, msg={msg}",
                permanent=_is_permanent_refresh_error(code, f"{error or ''} {msg}"),
            )

        access_token = payload.get("access_token")
        new_refresh_token = payload.get("refresh_token")
        expires_in = payload.get("expires_in")
        access_token = access_token.strip() if isinstance(access_token, str) else ""
        new_refresh_token = new_refresh_token.strip() if isinstance(new_refresh_token, str) else ""
        if not access_token or not new_refresh_token or not isinstance(expires_in, int):
            raise FeishuTokenRefreshError(
                "Feishu user token refresh response is missing access_token, "
                "refresh_token, or expires_in.",
                permanent=False,
            )

        return FeishuRefreshedToken(
            access_token=access_token,
            refresh_token=new_refresh_token,
            expires_in=expires_in,
        )

    def _refresh_legacy_user_access_token_sync(self, refresh_token: str) -> FeishuRefreshedToken:
        try:
            from lark_oapi.api.authen.v1 import (
                CreateRefreshAccessTokenRequest,
                CreateRefreshAccessTokenRequestBody,
            )
        except ImportError as exc:
            raise FeishuTokenRefreshError(
                "lark-oapi is required to refresh legacy Feishu user tokens. "
                "Install it with: pip install lark-oapi>=1.0.0",
                permanent=True,
            ) from exc

        request = (
            CreateRefreshAccessTokenRequest.builder()
            .request_body(
                CreateRefreshAccessTokenRequestBody.builder()
                .grant_type(FEISHU_REFRESH_GRANT_TYPE)
                .refresh_token(refresh_token)
                .build()
            )
            .build()
        )
        try:
            response = self._get_client().authen.v1.refresh_access_token.create(request)
        except FeishuTokenRefreshError:
            raise
        except Exception as exc:
            raise FeishuTokenRefreshError(
                f"Failed to refresh Feishu user token: {exc}",
                permanent=False,
            ) from exc

        if not response.success():
            code = getattr(response, "code", None)
            msg = getattr(response, "msg", "") or ""
            raise FeishuTokenRefreshError(
                f"Feishu user token refresh failed: code={code}, msg={msg}",
                permanent=_is_permanent_refresh_error(code, msg),
            )

        data = getattr(response, "data", None)
        access_token = (getattr(data, "access_token", None) or "").strip()
        new_refresh_token = (getattr(data, "refresh_token", None) or "").strip()
        expires_in = getattr(data, "expires_in", None)
        if not access_token or not new_refresh_token or not isinstance(expires_in, int):
            raise FeishuTokenRefreshError(
                "Feishu user token refresh response is missing access_token, "
                "refresh_token, or expires_in.",
                permanent=False,
            )

        return FeishuRefreshedToken(
            access_token=access_token,
            refresh_token=new_refresh_token,
            expires_in=expires_in,
        )

    def _get_client(self):
        if self._client is None:
            try:
                import lark_oapi as lark
            except ImportError as exc:
                raise FeishuTokenRefreshError(
                    "lark-oapi is required to refresh legacy Feishu user tokens. "
                    "Install it with: pip install lark-oapi>=1.0.0",
                    permanent=True,
                ) from exc

            builder = (
                lark.Client.builder()
                .app_id(self._credentials.app_id)
                .domain(self._credentials.domain)
                .timeout(self._credentials.request_timeout)
            )
            if self._credentials.client_assertion_binding:
                builder = builder.client_assertion_provider(
                    self._credentials.client_assertion_binding.provider
                )
                if self._credentials.oauth_base_url:
                    builder = builder.oauth_base_url(self._credentials.oauth_base_url)
            else:
                builder = builder.app_secret(self._credentials.app_secret)
                if self._credentials.oauth_base_url:
                    builder = builder.oauth_base_url(self._credentials.oauth_base_url)
            self._client = builder.build()
        return self._client


def _parse_expires_at(value: Any) -> Optional[datetime]:
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed


def _is_permanent_refresh_error(code: Any, msg: str) -> bool:
    text = f"{code or ''} {msg or ''}".lower()
    permanent_terms = (
        "invalid",
        "expired",
        "revoked",
        "unauthorized",
        "not exist",
        "not found",
        "mismatch",
        "refresh token",
        "refresh_token",
    )
    return any(term in text for term in permanent_terms)
