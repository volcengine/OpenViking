# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""OIDC (OpenID Connect) authentication plugin.

Supports validating JWT tokens from external OIDC providers (Okta, Auth0, Keycloak, etc.)
and mapping claims to OpenViking identities.
"""

from __future__ import annotations

import asyncio
import sys
from typing import Any, Dict, Optional, Tuple

from fastapi import Request

from openviking.core.identifiers import (
    validate_account_id,
    validate_identifier_part,
    validate_user_id,
)
from openviking.observability.log_safety import safe_uri_for_log
from openviking.server.auth.identity_mapping import IdentityMapper
from openviking.server.auth.oidc_config import OIDCConfig
from openviking.server.auth.plugin import AuthPlugin
from openviking.server.identity import ResolvedIdentity, Role
from openviking_cli.exceptions import UnauthenticatedError
from openviking_cli.utils import get_logger

logger = get_logger(__name__)


def _check_jwt_available() -> bool:
    """Lazy check for JWT library availability (cached after first call)."""
    global httpx, jwt, ExpiredSignatureError, InvalidTokenError, PyJWTError

    if not hasattr(_check_jwt_available, "_cached"):
        try:
            import httpx  # noqa: F401
            import jwt  # noqa: F401
            from jwt.exceptions import (  # noqa: F401
                ExpiredSignatureError,
                InvalidTokenError,
                PyJWTError,
            )

            _check_jwt_available._cached = True
        except ImportError:
            logger.error(
                "JWT libraries not available. OIDC authentication will not work. "
                "Install with: uv pip install 'PyJWT[crypto]>=2.15.1,<3' httpx"
            )
            _check_jwt_available._cached = False
    return _check_jwt_available._cached


_RSA_ALGORITHMS = (
    "RS256",
    "RS384",
    "RS512",
    "PS256",
    "PS384",
    "PS512",
)

# Signing algorithms accepted from the IdP's JWKS. RS*/ES* cover today's
# enterprise IdPs; PS* and EdDSA were added for the 2026-12 post-quantum
# migration (IdPs rotating signing keys off ECDSA P-256; Chrome/Edge stop
# trusting P-256 CA chains on 2027-03-15). Symmetric HS* was removed: a
# public JWKS endpoint should not carry shared secrets, and accepting oct
# keys there only widens the misconfiguration surface.
_SUPPORTED_ALGORITHMS = (
    *_RSA_ALGORITHMS,
    "ES256",
    "ES384",
    "ES512",
    "EdDSA",
)

_DISCOVERY_PATH = "/.well-known/openid-configuration"
_DISCOVERY_TIMEOUT = 10.0


def _group_ids_from_claim(claims: Dict[str, Any], name: Optional[str]) -> tuple[str, ...] | None:
    if name is None:
        return None
    groups = claims.get(name, [])
    if not isinstance(groups, list):
        raise ValueError("OIDC groups claim must be an array of group IDs")
    for group in groups:
        if error := validate_identifier_part(group, "group_id"):
            raise ValueError(error)
    return tuple(dict.fromkeys(groups))


class OIDCAuthPlugin(AuthPlugin):
    """OIDC authentication plugin.

    Validates JWT tokens from an external OIDC provider and maps claims
    to OpenViking account/user identities.
    """

    auth_mode = "oidc"

    def __init__(self) -> None:
        self._config: Optional[OIDCConfig] = None
        self._jwks: Dict[str, Tuple[Any, Tuple[str, ...]]] = {}
        self._mapper: Optional[IdentityMapper] = None
        self._jwks_uri: Optional[str] = None
        self._discovery_lock = asyncio.Lock()

    async def resolve_identity(
        self,
        request: Request,
        *,
        api_key: Optional[str] = None,
        x_openviking_account: Optional[str] = None,
        x_openviking_user: Optional[str] = None,
    ) -> ResolvedIdentity:
        """Resolve identity from OIDC JWT token."""
        if not _check_jwt_available():
            raise UnauthenticatedError(
                "OIDC authentication not available: PyJWT and httpx are required"
            )
        if self._config is None:
            raise RuntimeError("OIDC config not initialized")
        if self._mapper is None:
            raise RuntimeError("Identity mapper not initialized")

        # Extract token from request
        token = self._extract_token(request, api_key)
        if not token:
            raise UnauthenticatedError("Missing OIDC JWT token")

        # Validate token and get claims
        try:
            claims = await self._validate_token(token)
            logger.debug("OIDC token validated", extra={"total": len(claims)})
        except UnauthenticatedError as e:
            logger.info(
                "OIDC token rejected",
                extra={"error_type": type(e).__name__, "error_code": "UNAUTHENTICATED"},
            )
            raise UnauthenticatedError(f"Invalid OIDC token: {e}") from e

        # Group membership can grant access through ACLs. OIDC roles stay USER.
        try:
            account_id = self._mapper.map_account_id(claims=claims)
            user_id = self._mapper.map_user_id(claims=claims)
            group_ids = _group_ids_from_claim(claims, self._config.groups_claim)
            # Validate the operator's mapping without rewriting identities:
            # replacing unsupported characters can merge distinct users or accounts.
            validation_error = validate_account_id(account_id) or validate_user_id(user_id)
            if validation_error:
                raise ValueError(validation_error)
        except ValueError as e:
            logger.info(
                "OIDC identity mapping rejected",
                extra={"error_type": type(e).__name__, "error_code": "UNAUTHENTICATED"},
            )
            raise UnauthenticatedError(
                f"Failed to map OIDC identity: {e} "
                "Configure identity claims that produce valid OpenViking IDs; "
                "user IDs must uniquely identify users within each account."
            ) from e

        logger.debug(
            "OIDC identity authenticated",
            extra={"account_id": account_id, "user_id": user_id, "role": Role.USER},
        )

        return ResolvedIdentity(
            role=Role.USER, account_id=account_id, user_id=user_id, group_ids=group_ids
        )

    def _extract_token(
        self, request: Request, api_key: Optional[str] = None
    ) -> Optional[str]:
        """Extract JWT token from request."""
        if self._config is None:
            return None

        # Try Authorization header first
        if self._config.token_location == "header":
            auth_header = request.headers.get(self._config.token_header_name)
            if auth_header:
                prefix = self._config.token_header_prefix
                if prefix and auth_header.startswith(prefix):
                    return auth_header[len(prefix):].strip()
                # Without a configured prefix, accept raw bearer token
                return auth_header.strip()

        # Try query parameter
        if self._config.token_location == "query":
            query_params = request.query_params
            token = query_params.get("access_token")
            if token:
                return token

        # Fallback: check if api_key is a JWT (to support SDK use)
        if api_key and api_key.count(".") == 2:
            # Looks like a JWT (header.payload.signature)
            return api_key

        return None

    async def _validate_token(self, token: str) -> Dict[str, Any]:
        """Validate JWT token and return claims."""
        if self._config is None:
            raise RuntimeError("OIDC config not initialized")

        # Get key ID from token header
        try:
            header = jwt.get_unverified_header(token)
        except InvalidTokenError as e:
            raise UnauthenticatedError("Invalid token format") from e

        kid = header.get("kid")
        if not kid:
            raise UnauthenticatedError("Token header missing 'kid'")

        # Get key for validation
        signing_key, algorithms = await self._get_key(kid)

        # audience is guaranteed non-None after validate_config() — either the
        # operator configured it explicitly or we fell back to client_id.
        # Audience validation must NEVER be skipped: an IdP commonly issues
        # tokens for many audiences, and accepting a token intended for another
        # application would be a cross-client trust violation.
        assert self._effective_audience is not None

        allowed_clients = self._config.allowed_client_ids
        try:
            claims = jwt.decode(
                token,
                signing_key,
                algorithms=algorithms,
                options={
                    "require": ["sub", "iat", "exp", "azp"] if allowed_clients is not None else [],
                    "verify_aud": True,
                    "verify_exp": True,
                    "verify_iss": True,
                },
                issuer=self._config.issuer,
                audience=self._effective_audience,
            )
        except ExpiredSignatureError:
            raise UnauthenticatedError("Token expired")
        except PyJWTError as e:
            raise UnauthenticatedError(f"Token validation failed: {e}") from e

        if allowed_clients is not None:
            # PyJWT already checked for the API audience. Only the authorized
            # party may appear alongside it in a cross-client token.
            azp = claims["azp"]
            if not claims["sub"] or azp not in allowed_clients:
                raise UnauthenticatedError("Invalid OIDC subject or authorized party")
            aud = claims["aud"]
            if isinstance(aud, list) and any(a not in (self._effective_audience, azp) for a in aud):
                raise UnauthenticatedError("Unexpected additional OIDC audience")
        elif "at_hash" in claims:
            # Only the client receiving both tokens can check at_hash (OIDC Core
            # §3.1.3.8). Keep rejecting it outside explicit cross-client trust.
            raise UnauthenticatedError("Cannot validate 'at_hash' without a paired access token")
        return claims

    async def _discover_jwks_uri(self) -> str:
        """Perform OIDC Discovery to locate the JWKS endpoint.

        Standard flow (per OpenID Connect Discovery 1.0):
        1. GET ``{issuer}/.well-known/openid-configuration``
        2. Read the ``jwks_uri`` field from the returned metadata.

        If an explicit ``jwks_uri`` is configured, it takes precedence and
        no discovery request is made.
        """
        if self._config is None:
            raise RuntimeError("OIDC config not initialized")

        if self._config.jwks_uri:
            return self._config.jwks_uri

        async with self._discovery_lock:
            # Re-check after acquiring the lock to avoid redundant fetches.
            if self._jwks_uri:
                return self._jwks_uri

            discovery_url = f"{self._config.issuer.rstrip('/')}{_DISCOVERY_PATH}"
            logger.info(
                "OIDC discovery started", extra={"target_id": safe_uri_for_log(discovery_url)}
            )
            try:
                async with httpx.AsyncClient(timeout=_DISCOVERY_TIMEOUT) as client:
                    response = await client.get(discovery_url)
                    response.raise_for_status()
                    metadata = response.json()
            except (httpx.HTTPError, ValueError) as e:
                logger.error(
                    "OIDC discovery failed",
                    extra={
                        "target_id": safe_uri_for_log(discovery_url),
                        "error_type": type(e).__name__,
                    },
                )
                raise UnauthenticatedError(
                    f"Failed to fetch OIDC discovery document from {discovery_url}: {e}"
                ) from e

            jwks_uri = metadata.get("jwks_uri")
            if not jwks_uri or not isinstance(jwks_uri, str):
                logger.error(
                    "OIDC discovery document is missing jwks_uri",
                    extra={"target_id": safe_uri_for_log(discovery_url)},
                )
                raise UnauthenticatedError(
                    "OIDC discovery document is missing 'jwks_uri'"
                )

            logger.info("OIDC discovery completed", extra={"target_id": safe_uri_for_log(jwks_uri)})
            self._jwks_uri = jwks_uri
            return jwks_uri

    async def _get_key(self, kid: str) -> Tuple[Any, Tuple[str, ...]]:
        """Get verification key and allowed algorithms for signature validation."""
        if self._config is None:
            raise RuntimeError("OIDC config not initialized")

        # Return cached key if available
        if kid in self._jwks:
            return self._jwks[kid]

        jwks_uri = await self._discover_jwks_uri()

        try:
            async with httpx.AsyncClient(timeout=10.0) as client:
                response = await client.get(jwks_uri)
                response.raise_for_status()
                jwks = response.json()
        except (httpx.HTTPError, ValueError) as e:
            logger.error(
                "OIDC signing key fetch failed",
                extra={"target_id": safe_uri_for_log(jwks_uri), "error_type": type(e).__name__},
            )
            raise UnauthenticatedError("Failed to fetch JWKS") from e

        # Process keys and cache them. A JWK's "alg" member is optional
        # (RFC 7517 §4.4): bind keys that declare an algorithm to that single
        # algorithm, and otherwise allow the supported signing algorithms for
        # the key type.
        failed_keys = 0
        for key_dict in jwks.get("keys", []):
            key_kid = key_dict.get("kid")
            if not key_kid or key_dict.get("use") not in (None, "sig"):
                continue
            declared_alg = key_dict.get("alg")
            if declared_alg is not None and declared_alg not in _SUPPORTED_ALGORITHMS:
                continue
            try:
                jwk = jwt.PyJWK.from_dict(key_dict)
            except Exception as e:  # noqa: BLE001
                failed_keys += 1
                logger.debug(
                    "OIDC signing key skipped",
                    extra={"error_type": type(e).__name__},
                )
                continue
            if declared_alg is not None:
                algorithms: Tuple[str, ...] = (declared_alg,)
            elif jwk.algorithm_name not in _SUPPORTED_ALGORITHMS:
                continue
            elif jwk.key_type == "RSA":
                algorithms = _RSA_ALGORITHMS
            else:
                algorithms = (jwk.algorithm_name,)
            self._jwks[key_kid] = (jwk.key, algorithms)

        if failed_keys:
            logger.info("OIDC invalid signing keys skipped", extra={"skipped": failed_keys})

        if kid not in self._jwks:
            raise UnauthenticatedError(f"Unknown key ID: {kid}")

        return self._jwks[kid]

    def validate_config(self, config) -> None:
        """Validate OIDC configuration.

        Enforces that an audience can be resolved (explicit ``audience`` or
        ``client_id``) so that tokens issued for other clients are rejected.
        """
        if config.oidc is None:
            print(
                "auth_mode=oidc but 'oidc' section missing in config. "
                "Please configure the OIDC provider settings.",
                file=sys.stderr,
                flush=True,
            )
            sys.exit(1)

        if not config.oidc.issuer:
            print("OIDC config missing 'issuer'", file=sys.stderr, flush=True)
            sys.exit(1)

        if not config.oidc.audience and not config.oidc.client_id:
            print(
                "OIDC config requires either 'audience' or 'client_id' to "
                "validate the token's 'aud' claim. Refusing to start without "
                "audience validation.",
                file=sys.stderr,
                flush=True,
            )
            sys.exit(1)

        logger.info("OIDC config validated successfully")

    async def initialize(self, app, service, config) -> None:
        """Initialize OIDC plugin."""
        if config.oidc is None:
            raise RuntimeError("OIDC config missing")

        self._config = config.oidc
        self._mapper = IdentityMapper(self._config.identity)

        # Resolve the effective audience once. Explicit audience wins;
        # otherwise fall back to client_id (standard OIDC ID token contract).
        self._effective_audience: Optional[str] = (
            self._config.audience or self._config.client_id
        )

        logger.info(
            "OIDC auth plugin initialized",
            extra={"target_id": safe_uri_for_log(self._config.issuer)},
        )

    def can_skip_api_key_for_bot_proxy(self) -> bool:
        """OIDC does not declare bot-proxy compatibility until VikingBot
        natively understands the ``oidc`` auth mode and can propagate the
        bearer token to downstream tool calls.

        Returning False here makes ``--with-bot`` fail fast with a clear
        error instead of producing a silent auth-mode mismatch at runtime.
        """
        return False
