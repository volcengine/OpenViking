# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Request-scoped Feishu configuration and API clients."""

from contextlib import contextmanager
from dataclasses import dataclass, field, replace
from functools import cached_property
from typing import TYPE_CHECKING, Any, Generator, Optional
from urllib.parse import urlparse

from openviking_cli.exceptions import OpenVikingError
from openviking_cli.utils.config.parser_config import FeishuConfig

from .feishu_auth import (
    FeishuAppCredentials,
    get_feishu_tenant_token,
    resolve_feishu_app_credentials,
)

if TYPE_CHECKING:
    from lark_oapi.core.cache import ICache

    from .feishu_token import FeishuTenantTokenCache


def normalize_lark_file(options: dict[str, Any]) -> Optional[dict[str, str]]:
    """Select the same explicit identity for preflight and Understanding."""
    raw = options.get("lark_file")
    if raw is None:
        raw = {"user_access_token": options.get("feishu_access_token")}
    if not isinstance(raw, dict):
        raise ValueError("lark_file must be an object")
    auth = {
        key: value.strip()
        for key in ("user_access_token", "tenant_access_token")
        if isinstance(value := raw.get(key), str) and value.strip()
    }
    user_token = options.get("feishu_access_token")
    if isinstance(user_token, str) and user_token.strip():
        if "tenant_access_token" in auth:
            raise ValueError(
                "lark_file must contain exactly one of user_access_token or tenant_access_token"
            )
        if "user_access_token" in auth and auth["user_access_token"] != user_token.strip():
            raise ValueError("Conflicting Feishu user access tokens")
        auth["user_access_token"] = user_token.strip()
    if len(auth) > 1:
        raise ValueError(
            "lark_file must contain exactly one of user_access_token or tenant_access_token"
        )
    return auth or None


def _default_api_domain(source_url: str) -> str:
    host = (urlparse(source_url).hostname or "").lower()
    if host.endswith(("larksuite.com", "larkoffice.com")):
        return "https://open.larksuite.com"
    return "https://open.feishu.cn"


@dataclass(frozen=True, slots=True)
class FeishuAccessContext:
    """Immutable configuration snapshot for one accessor operation."""

    config: FeishuConfig = field(repr=False)
    credentials: Optional[FeishuAppCredentials] = field(default=None, repr=False)

    @classmethod
    def from_request(
        cls,
        source_url: str,
        *,
        config: Optional[FeishuConfig] = None,
        credentials: Optional[FeishuAppCredentials] = None,
    ) -> "FeishuAccessContext":
        effective_config = config
        if effective_config is None:
            effective_config = replace(
                FeishuConfig(),
                domain=_default_api_domain(source_url),
            )
        return cls(config=effective_config, credentials=credentials)


class FeishuApiSession:
    """Own lark-oapi clients for exactly one accessor operation."""

    def __init__(
        self,
        context: FeishuAccessContext,
        *,
        tenant_token_cache: Optional["ICache"] = None,
        tenant_access_token: Optional[str] = None,
    ):
        self.context = context
        self.tenant_access_token = tenant_access_token
        self._clients: dict[bool, Any] = {}
        self._cache_backend = tenant_token_cache
        self._credentials = context.credentials

    @cached_property
    def _tenant_token_cache(self) -> "FeishuTenantTokenCache":
        from .feishu_token import resolve_feishu_tenant_token_cache

        return resolve_feishu_tenant_token_cache(self._cache_backend)

    def application_credentials(self) -> FeishuAppCredentials:
        if self._credentials is None:
            self._credentials = resolve_feishu_app_credentials(config=self.context.config)
        return self._credentials

    def client(self, *, use_user_token: bool) -> Any:
        cached = self._clients.get(use_user_token)
        if cached is not None:
            return cached

        try:
            import lark_oapi as lark
        except ImportError:
            raise ImportError(
                "lark-oapi is required for Feishu document parsing. "
                "Install it with: pip install lark-oapi>=1.0.0"
            )

        builder = (
            lark.Client.builder()
            .domain(self.context.config.domain)
            .timeout(self.context.config.request_timeout)
            .enable_set_token(True)
        )
        if not (use_user_token or self.tenant_access_token):
            credentials = self.application_credentials()
            builder = builder.app_id(credentials.app_id).cache(self._tenant_token_cache)
            if credentials.oauth_base_url:
                builder = builder.oauth_base_url(credentials.oauth_base_url)
            # Authentication is prepared separately; SDK providers override explicit tokens.
            if not credentials.client_assertion_binding:
                builder = builder.app_secret(credentials.app_secret)

        client = builder.build()
        self._clients[use_user_token] = client
        return client

    @contextmanager
    def tenant_token_cache_scope(self) -> Generator[str, None, None]:
        """Prepare a token before admission and bind its Account namespace."""
        credentials = self.application_credentials()
        try:
            token = get_feishu_tenant_token(credentials, self._tenant_token_cache)
        except ValueError:
            raise OpenVikingError(
                "Failed to obtain Feishu tenant token", code="UNAUTHENTICATED"
            ) from None
        with self._tenant_token_cache.sdk_scope(
            app_id=credentials.app_id,
            app_secret=credentials.app_secret,
            domain=credentials.domain,
            auth_identity=credentials.cache_identity,
        ):
            yield token
