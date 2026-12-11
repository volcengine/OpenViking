# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Minimal Elasticsearch REST client used by the vector backend.

Only the endpoints the vector backend needs are wrapped. The client talks to
plain HTTP so OpenViking does not pull the ``elasticsearch`` package, whose
version would have to track the server major version.
"""

from __future__ import annotations

import json
from typing import Any, Iterable, Optional

import httpx

from openviking.observability.log_safety import short_hash
from openviking_cli.utils import get_logger

logger = get_logger(__name__)

# Elasticsearch 8.0 is the oldest supported line: it introduced the
# filter-aware ``knn`` search this backend relies on (7.x can only filter after
# the graph walk, which is why 7.x is not supported). 9.0 keeps that API and
# changes dense_vector defaults around quantization, which the mapping pins
# explicitly. 10 removes APIs this backend has not been checked against, so it
# is refused rather than assumed to work.
_MIN_SUPPORTED_VERSION = (8, 0)
_MAX_SUPPORTED_MAJOR = 9


class ElasticsearchError(RuntimeError):
    """A request the Elasticsearch backend sent was rejected or failed."""

    def __init__(self, status_code: int, method: str, path: str, body: str):
        self.status_code = status_code
        self.method = method
        self.path = path
        self.body = body
        super().__init__(
            f"Elasticsearch {method} {path} failed with HTTP {status_code}: {body[:1000]}"
        )


class ElasticsearchUnavailableError(ElasticsearchError):
    """No configured host answered the request."""


def parse_version(number: str) -> tuple[int, int]:
    parts = (number or "").split(".")
    try:
        return int(parts[0]), int(parts[1])
    except (IndexError, ValueError):
        return 0, 0


class ElasticsearchClient:
    """Thin synchronous REST client with host failover."""

    def __init__(
        self,
        hosts: Iterable[str],
        *,
        username: Optional[str] = None,
        password: Optional[str] = None,
        api_key: Optional[str] = None,
        verify_certs: bool = True,
        ca_certs: Optional[str] = None,
        request_timeout: float = 30.0,
        transport: Optional[httpx.BaseTransport] = None,
    ):
        self._hosts = [host.rstrip("/") for host in hosts]
        if not self._hosts:
            raise ValueError("Elasticsearch client requires at least one host")
        self._host = self._hosts[0]
        headers = {"Accept": "application/json"}
        if api_key:
            headers["Authorization"] = f"ApiKey {api_key}"
            auth = None
        else:
            auth = (username, password) if username else None
        verify: Any = ca_certs if ca_certs else verify_certs
        self._client = httpx.Client(
            auth=auth,
            headers=headers,
            verify=verify,
            timeout=request_timeout,
            transport=transport,
        )
        self._server_version: Optional[tuple[int, int]] = None

    # ------------------------------------------------------------------
    # Transport
    # ------------------------------------------------------------------

    @property
    def host(self) -> str:
        return self._host

    @property
    def server_version(self) -> Optional[tuple[int, int]]:
        return self._server_version

    def _send(
        self,
        host: str,
        method: str,
        path: str,
        *,
        json_body: Any = None,
        params: Optional[dict[str, Any]] = None,
        ndjson: Optional[str] = None,
    ) -> httpx.Response:
        headers = {"Content-Type": "application/x-ndjson"} if ndjson is not None else None
        content = ndjson.encode("utf-8") if ndjson is not None else None
        return self._client.request(
            method,
            f"{host}{path}",
            content=content,
            json=None if content is not None else json_body,
            params=params,
            headers=headers,
        )

    def request(
        self,
        method: str,
        path: str,
        *,
        json_body: Any = None,
        params: Optional[dict[str, Any]] = None,
        ndjson: Optional[str] = None,
        allow_status: Iterable[int] = (),
        head: bool = False,
    ) -> dict[str, Any]:
        """Send a request, rotating hosts on transport errors."""
        allowed = set(allow_status)
        last_error: Optional[Exception] = None
        for host in [self._host, *[h for h in self._hosts if h != self._host]]:
            try:
                response = self._send(
                    host,
                    method,
                    path,
                    json_body=json_body,
                    params=params,
                    ndjson=ndjson,
                )
            except httpx.HTTPError as error:
                last_error = error
                logger.info(
                    "elasticsearch host unreachable host=%s error_type=%s",
                    short_hash(host),
                    type(error).__name__,
                )
                continue
            self._host = host
            if response.status_code in allowed or response.status_code < 400:
                payload = {"status": response.status_code}
                if not head:
                    payload.update(_response_json(response))
                return payload
            if response.status_code >= 400 and not head:
                raise ElasticsearchError(response.status_code, method, path, _safe_body(response))
            return {"status": response.status_code}
        raise ElasticsearchUnavailableError(0, method, path, str(last_error))

    def head(self, path: str) -> bool:
        result = self.request("HEAD", path, allow_status=(200, 404), head=True)
        return result.get("status") == 200

    def close(self) -> None:
        self._client.close()

    # ------------------------------------------------------------------
    # Cluster
    # ------------------------------------------------------------------

    def check_version(self) -> tuple[int, int]:
        """Verify a supported server and remember its version."""
        info = self.request("GET", "/")
        number = (info.get("version") or {}).get("number") or ""
        version = parse_version(number)
        if version < _MIN_SUPPORTED_VERSION or version[0] > _MAX_SUPPORTED_MAJOR:
            raise RuntimeError(
                f"OpenViking elasticsearch backend requires Elasticsearch 8.0 through "
                f"{_MAX_SUPPORTED_MAJOR}.x, server reports {number or 'unknown'}"
            )
        self._server_version = version
        return version

    def bulk(self, lines: list[str], *, refresh: Optional[str] = None) -> dict[str, Any]:
        params = {"refresh": refresh} if refresh is not None else None
        return self.request(
            "POST",
            "/_bulk",
            ndjson="\n".join(lines) + "\n",
            params=params,
        )


def _response_json(response: httpx.Response) -> dict[str, Any]:
    if not response.content:
        return {}
    try:
        payload = response.json()
    except json.JSONDecodeError:
        return {"body": response.text}
    return payload if isinstance(payload, dict) else {"body": payload}


def _safe_body(response: httpx.Response) -> str:
    try:
        payload = response.json()
    except json.JSONDecodeError:
        return response.text[:1000]
    error = payload.get("error") if isinstance(payload, dict) else payload
    if isinstance(error, dict):
        error = error.get("reason") or error.get("type") or error
    return str(error)[:1000]
