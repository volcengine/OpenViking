# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""API key mode authentication plugin."""

from __future__ import annotations

import re
import sys
from typing import Optional

from fastapi import Request

from openviking.config.binding import has_valid_cluster_resources
from openviking.server.auth.plugin import AuthPlugin
from openviking.server.identity import ResolvedIdentity, Role
from openviking.server.store_assembly import build_api_key_manager
from openviking_cli.exceptions import PermissionDeniedError, UnauthenticatedError
from openviking_cli.utils.config import get_openviking_config

_API_KEY_ROOT_ALLOWED_PATHS = {
    "/api/v1/system/status",
    "/api/v1/system/wait",
    "/api/v1/debug/health",
    "/api/v1/pack/backup-full",
    "/api/v1/pack/restore-full",
    "/api/v1/pack/upload-full",
}
_API_KEY_ROOT_ALLOWED_PREFIXES = (
    "/api/v1/admin",
    "/api/v1/observer",
    "/api/v1/console",
    "/api/v1/tasks",
)


def _api_key_root_can_access_path(path: str) -> bool:
    if path in _API_KEY_ROOT_ALLOWED_PATHS:
        return True
    if re.fullmatch(
        r"/api/v1/pack/download-full/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?:/[0-9]+)?",
        path,
    ):
        return True
    if re.fullmatch(
        r"/api/v1/pack/download/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
        r"(?:/manifest|/parts/[0-9]+)?",
        path,
    ):
        return True
    if path.startswith(_API_KEY_ROOT_ALLOWED_PREFIXES):
        return True
    return False


async def root_pack_check_path(request: Request) -> str:
    """Authorize shared full-mode requests with the existing full-route policy."""
    path = request.url.path
    if request.method != "POST":
        return path
    if path in {"/api/v1/pack/backup", "/api/v1/pack/restore"}:
        try:
            body = await request.json()
        except ValueError:
            return path
        if isinstance(body, dict) and body.get("full") is True:
            return f"{path}-full"
    elif path == "/api/v1/resources/temp_upload":
        form = await request.form()
        if form.get("purpose") == "full_dump":
            return "/api/v1/pack/upload-full"
    return path


def _remove_header(request: Request, name: bytes) -> None:
    """Remove a header from the underlying request scope.

    Starlette's Headers object is immutable; we mutate the raw scope list
    so downstream middleware and handlers do not see the header.
    """
    scope_headers = request.scope.get("headers", [])
    request.scope["headers"] = [
        (key, value) for key, value in scope_headers if key.lower() != name.lower()
    ]


class ApiKeyAuthPlugin(AuthPlugin):
    """Compose credential verification and local identity resolution.

    Supports OAuth bearer tokens layered on top of API keys.
    """

    auth_mode = "api_key"

    def __init__(self) -> None:
        self._api_key_manager = None

    async def resolve_identity(
        self,
        request: Request,
        *,
        api_key: Optional[str] = None,
        x_openviking_account: Optional[str] = None,
        x_openviking_user: Optional[str] = None,
    ) -> ResolvedIdentity:
        manager = request.app.state.api_key_manager

        if not api_key:
            raise UnauthenticatedError("Missing API Key when resolving identity.")

        # OAuth 2.1 fast path
        oauth_identity = await self._try_resolve_oauth_token(
            request,
            api_key,
            x_openviking_account=x_openviking_account,
            x_openviking_user=x_openviking_user,
        )
        if oauth_identity is not None:
            return oauth_identity

        identity = await manager.resolve_identity(api_key)
        identity.account_id = identity.account_id or "default"
        identity.user_id = identity.user_id or "default"

        # Silently ignore identity assertion headers in api_key mode.
        # Older clients may send these headers out of habit; clearing them
        # avoids breaking compatibility without weakening security.
        if x_openviking_account:
            _remove_header(request, b"x-openviking-account")
        if x_openviking_user:
            _remove_header(request, b"x-openviking-user")

        return identity

    async def _try_resolve_oauth_token(
        self,
        request: Request,
        api_key: str,
        *,
        x_openviking_account: Optional[str],
        x_openviking_user: Optional[str],
    ) -> Optional[ResolvedIdentity]:
        """Attempt to verify the bearer as an OAuth-issued opaque access token.

        Returns the resolved identity on success. Returns None when the bearer
        doesn't carry the OAuth access-token prefix or when OAuth isn't enabled.
        Raises UnauthenticatedError when the bearer IS prefix-tagged but lookup
        fails — fail-closed.
        """
        from openviking.server.oauth.provider import ACCESS_TOKEN_PREFIX

        if not api_key.startswith(ACCESS_TOKEN_PREFIX):
            return None
        provider = getattr(request.app.state, "oauth_provider", None)
        if provider is None:
            return None

        record = await provider.load_access_token(api_key)
        if record is None:
            raise UnauthenticatedError("OAuth access token is invalid, expired, or revoked")

        import hmac

        recorded_fp = record.authorizing_key_fp
        manager = request.app.state.api_key_manager
        current_fp = await manager.get_user_key_fingerprint(record.account_id, record.user_id)
        if not recorded_fp or not current_fp or not hmac.compare_digest(recorded_fp, current_fp):
            raise UnauthenticatedError(
                "OAuth token's authorizing API key has been rotated or revoked; "
                "please re-authorize the client."
            )

        identity = await manager.resolve_oauth_identity(
            record.account_id,
            record.user_id,
            Role(record.role),
        )

        # Silently ignore identity assertion headers in api_key mode.
        if x_openviking_account:
            _remove_header(request, b"x-openviking-account")
        if x_openviking_user:
            _remove_header(request, b"x-openviking-user")

        return identity

    def validate_config(self, config) -> None:
        if config.root_api_key and config.root_api_key != "":
            return
        if _is_localhost(config.host):
            print(
                "server.auth_mode='api_key' requires server.root_api_key to be configured. "
                'To run without authentication on localhost, either set server.auth_mode="dev" '
                "or simply remove the server.auth_mode setting to auto-detect.",
                file=sys.stderr,
                flush=True,
            )
        else:
            print(
                "SECURITY: server.auth_mode='api_key' requires server.root_api_key "
                "to be configured for a non-localhost server.host.",
                file=sys.stderr,
                flush=True,
            )
        print(
            'Set server.root_api_key in ov.conf, or use server.auth_mode="dev" (localhost only).',
            file=sys.stderr,
            flush=True,
        )
        sys.exit(1)

    async def initialize(self, app, service, config) -> None:
        if not config.root_api_key or config.root_api_key == "":
            raise RuntimeError("api_key mode requires root_api_key")
        manager = build_api_key_manager(
            root_key=config.root_api_key,
            viking_fs=service.viking_fs,
            api_key_hashing_enabled=config.api_key_hashing_enabled,
            service_name=app.state.service_name,
            account_store_provider=config.account_store.provider,
            account_store_params=config.account_store.params,
            account_store_watch_enabled=config.api_key_watch_enabled,
            account_store_watch_interval_seconds=config.api_key_watch_interval_seconds,
            bootstrap_default_account=has_valid_cluster_resources(get_openviking_config()),
            issue_user_keys=True,
        )
        await manager.load()
        if service.viking_fs.acl_manager is not None:
            service.viking_fs.acl_manager.set_principal_directory(manager)
        self._api_key_manager = manager
        app.state.api_key_manager = manager

    async def shutdown(self) -> None:
        manager = getattr(self, "_api_key_manager", None)
        try:
            if manager is not None:
                await manager.close()
        finally:
            self._api_key_manager = None

    def get_request_context_checks(
        self,
        path: str,
        identity: ResolvedIdentity,
    ) -> None:
        if (
            identity.role == Role.ROOT
            and not identity.from_oauth
            and not _api_key_root_can_access_path(path)
        ):
            raise PermissionDeniedError(
                "ROOT API keys cannot access tenant-scoped data APIs in api_key mode. "
                "Use a user/admin API key for data access, or trusted mode for upstream "
                "identity assertion."
            )


def _is_localhost(host: str) -> bool:
    return host in {"127.0.0.1", "localhost", "::1"}
