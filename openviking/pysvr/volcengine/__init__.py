"""Volcengine Signature V4 request signing, backed by the ``ov_svr_python``
Rust extension's ``volcengine`` submodule (byte-exact mirror of the
``volcengine`` Python SDK's ``SignerV4``; see ``crates/ov_svr/volcengine``
for the Rust core and ``crates/ov_svr-python`` for the unified bindings and
their cross-language golden vectors).

Typical use::

    from openviking.pysvr.volcengine import Credential, sign_request

    headers = sign_request(
        method="POST",
        host="vikingdb.cn-beijing.volcengineapi.com",
        path="/",
        query={"Action": "GetVikingdbCollection", "Version": "2025-06-09"},
        headers={
            "Accept": "application/json",
            "Content-Type": "application/json",
            "Host": "vikingdb.cn-beijing.volcengineapi.com",
            "User-Agent": "openviking/0.1.0",
        },
        body='{"ProjectName": "default"}',
        credential=Credential(ak, sk, service="vikingdb", region="cn-beijing"),
    )
    headers.update(original_headers)  # merge onto the outgoing request

For BytePlus (the international platform) the same service name applies;
pass the BytePlus region instead, e.g. ``region="ap-southeast-1"``, and the
matching BytePlus endpoint host.

The returned mapping contains exactly the headers the signer wrote:
``X-Date``, ``X-Content-Sha256``, ``X-Security-Token`` (STS credentials only),
``Authorization``, and the default ``Content-Type`` when one was injected for
a non-GET request missing it.

The native extension is loaded lazily on first call, so importing this module
never requires the Rust build to be present.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any, Mapping, Optional, Sequence, Union

from openviking.pysvr import load_native

#: Native PyO3 module backing this package (``ov_svr_python.volcengine``,
#: from ``crates/ov_svr-python``).
NATIVE_MODULE = "ov_svr_python"


class TransportError(Exception):
    """Network-level transport failure (connect/timeout/send); always retryable.

    Raised by :meth:`HttpClient.request`; callers translate it into
    ``openviking.storage.errors.ConnectionError``.
    """


class InvalidRequestError(ValueError):
    """Invalid request input (unsupported HTTP method, wrong argument types)."""


@dataclass(frozen=True)
class Credential:
    """Volcengine/BytePlus API credentials.

    Mirrors ``volcengine.Credentials.Credentials(ak, sk, service, region,
    session_token='')``: ``service`` and ``region`` feed the signing key
    derivation. VikingDB uses service ``"vikingdb"`` on both the Volcengine
    and BytePlus (international) platforms; ``region`` must match the
    endpoint being called (e.g. ``"cn-beijing"`` for Volcengine China,
    ``"ap-southeast-1"`` for BytePlus Johor). An empty ``session_token``
    means permanent AK/SK auth while a non-empty one carries an STS
    temporary token.
    """

    access_key: str
    secret_key: str
    service: str
    region: str
    session_token: str = ""


def sign_request(
    *,
    method: str,
    host: str,
    path: str = "/",
    query: Optional[Mapping[str, Union[str, Sequence[str]]]] = None,
    headers: Optional[Mapping[str, str]] = None,
    body: Optional[Union[str, bytes]] = None,
    credential: Credential,
    x_date: Optional[str] = None,
) -> dict[str, str]:
    """Sign one Volcengine API request and return the headers the signer wrote.

    Args:
        method: HTTP method, e.g. ``"POST"`` (compared to ``"GET"`` exactly).
        host: Host without scheme, e.g. ``"vikingdb.cn-beijing.volcengineapi.com"``.
        path: Request path; empty paths are normalized to ``"/"``.
        query: Query parameters; a list value repeats the key and keeps order.
        headers: Outgoing headers with their original case; the signer's
            whitelist matches names case-sensitively (``Content-Type``,
            ``Content-Md5``, ``Host``, and any ``X-`` prefix), exactly like
            the Volcengine SDK.
        body: Request payload as ``str`` (UTF-8) or ``bytes``; ``None`` signs
            an empty body.
        credential: Volcengine credentials.
        x_date: Optional fixed signing instant, format ``%Y%m%dT%H%M%SZ``,
            for reproducible signatures; defaults to the current UTC time.

    Returns:
        The headers to attach to the outgoing request (see module docstring).

    Raises:
        TypeError: If a query value is neither a string nor a list of strings,
            or ``body`` is neither ``str``, ``bytes``, nor ``None``.
        ValueError: If ``x_date`` does not match ``%Y%m%dT%H%M%SZ``.
        ImportError: If the ``ov_svr_python`` native extension is missing.
    """
    native = load_native(NATIVE_MODULE)
    return dict(
        native.volcengine.sign_request(
            method=method,
            host=host,
            path=path,
            query=dict(query or {}),
            headers=dict(headers or {}),
            body=body,
            access_key=credential.access_key,
            secret_key=credential.secret_key,
            service=credential.service,
            region=credential.region,
            session_token=credential.session_token,
            x_date=x_date,
        )
    )


# ── HTTP transport (replaces the requests-based VikingDB clients) ──


class HttpResponse:
    """Minimal duck-type subset of ``requests.Response``.

    Provides exactly the surface the VikingDB collection layers use:
    ``status_code``, ``json()``, and ``text``.
    """

    def __init__(self, status_code: int, body: bytes):
        self.status_code = status_code
        self._body = body

    def json(self) -> Any:
        return json.loads(self._body)

    @property
    def text(self) -> str:
        return self._body.decode("utf-8", errors="replace")

    def __repr__(self) -> str:  # pragma: no cover - debugging aid
        return f"<HttpResponse [{self.status_code}]>"


@dataclass(frozen=True)
class SignatureV4Auth:
    """Volcengine OpenAPI AK/SK (+ optional STS token) authentication."""

    credential: Credential


@dataclass(frozen=True)
class BearerAuth:
    """Data-plane API-key authentication (``Authorization: Bearer <token>``)."""

    token: str


class HttpClient:
    """Pooled synchronous HTTP client for the VikingDB API planes.

    One instance owns one native connection pool; create it once per client
    object and reuse it across requests, exactly like the pooled
    ``requests.Session`` it replaces. Requests block the calling thread,
    matching the previous semantics.

    The outgoing query string is built with the same canonicalization that is
    signed for ``SignatureV4Auth``, so the bytes on the wire are exactly the
    bytes that were signed.
    """

    def __init__(self):
        native = load_native(NATIVE_MODULE).volcengine
        self._client = native.HttpClient()
        self._native_connection_error = native.ConnectionError
        self._native_invalid_request_error = native.InvalidRequestError

    def request(
        self,
        *,
        method: str,
        scheme: str,
        host: str,
        path: str,
        query: Optional[Mapping[str, Union[str, Sequence[str]]]] = None,
        headers: Optional[Mapping[str, str]] = None,
        user_agent: str,
        body: Optional[Union[str, bytes]] = None,
        auth: Optional[Union[SignatureV4Auth, BearerAuth]] = None,
    ) -> HttpResponse:
        """Execute one HTTP request and return the response.

        Args:
            method: HTTP method, e.g. ``"POST"``.
            scheme: ``"http"`` or ``"https"``.
            host: Host with optional port, no scheme.
            path: Request path starting with ``/``.
            query: Query parameters; list values repeat the key in order.
            headers: Extra headers on top of the base set (Accept,
                Content-Type, Host, User-Agent), overriding by exact name.
            user_agent: ``User-Agent`` value, e.g. ``"openviking/<version>"``.
            body: Payload as ``str`` (UTF-8) or ``bytes``; ``None`` sends none.
            auth: ``None`` (custom headers only, private deployments),
                :class:`SignatureV4Auth`, or :class:`BearerAuth`.

        Returns:
            The server response regardless of status code.

        Raises:
            TransportError: On network-level failure (always retryable).
            InvalidRequestError: On invalid input.
        """
        common = dict(
            method=method,
            scheme=scheme,
            host=host,
            path=path,
            query=dict(query or {}),
            headers=dict(headers or {}),
            user_agent=user_agent,
            body=body,
        )
        try:
            if auth is None:
                status_code, body_bytes = self._client.execute_custom_headers(**common)
            elif isinstance(auth, SignatureV4Auth):
                credential = auth.credential
                status_code, body_bytes = self._client.execute_signature_v4(
                    access_key=credential.access_key,
                    secret_key=credential.secret_key,
                    region=credential.region,
                    session_token=credential.session_token,
                    service=credential.service,
                    **common,
                )
            elif isinstance(auth, BearerAuth):
                status_code, body_bytes = self._client.execute_bearer(
                    token=auth.token, **common
                )
            else:
                raise InvalidRequestError(f"unsupported auth: {auth!r}")
        except self._native_connection_error as exc:
            raise TransportError(str(exc)) from exc
        except self._native_invalid_request_error as exc:
            raise InvalidRequestError(str(exc)) from exc
        return HttpResponse(status_code, bytes(body_bytes))
