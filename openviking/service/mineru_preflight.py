# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""
Startup preflight and protocol discovery for self-hosted and hosted MinerU APIs.

MinerU 3.x and earlier expose ``GET /health`` and a deprecated synchronous
``POST /file_parse``. MinerU 4.x replaced both with a versioned ``/v1`` API, so
the parser has to know which contract an endpoint speaks before it sends a
document. ``wait_for_mineru_ready`` resolves that once per process and reports
the result as a :class:`MinerUProtocol`.
"""

import asyncio
import time
from dataclasses import dataclass, field
from typing import Any

import httpx

HEALTH_TIMEOUT = 5.0  # Total polling timeout in seconds.
HEALTH_POLL_INTERVAL = 0.2  # Delay between polls in seconds.
HEALTH_REQUEST_TIMEOUT = 0.5  # Per-request timeout in seconds.

LEGACY = "legacy"
V1 = "v1"

# MinerU 4.0 keeps the synchronous ``/v1/file_parse`` route on the API server,
# while 4.1 moved it to a separate service and made ``/v1/tasks`` the shared
# contract. The advertised feature names separate the two.
VARIANT_SYNC = "sync"
VARIANT_TASKS = "tasks"


@dataclass(frozen=True)
class MinerUProtocol:
    """Protocol an endpoint was found to speak."""

    mode: str  # "legacy" | "v1"
    variant: str | None = None  # None | "sync" | "tasks"
    version: str | None = None
    features: dict[str, Any] = field(default_factory=dict)


def mineru_base_url(endpoint: str) -> str:
    """Normalize a configured endpoint to the service base URL."""
    base = endpoint.rstrip("/")
    for suffix in ("/file_parse", "/v1"):
        if base.endswith(suffix):
            base = base[: -len(suffix)].rstrip("/")
    return base


def _protocol_from_health(payload: dict[str, Any]) -> MinerUProtocol:
    features = payload.get("features")
    features = features if isinstance(features, dict) else {}
    variant = VARIANT_TASKS if "task_output_formats" in features else VARIANT_SYNC
    version = payload.get("version")
    return MinerUProtocol(
        mode=V1,
        variant=variant,
        version=version if isinstance(version, str) else None,
        features=features,
    )


async def _probe(client, url: str, mode: str) -> tuple[MinerUProtocol | None, str, int | None]:
    """Probe one health route. Returns (protocol, error, status_code)."""
    try:
        response = await client.get(url)
        payload = response.json()
    except (httpx.HTTPError, ValueError) as exc:
        return None, str(exc) or exc.__class__.__name__, None

    payload = payload if isinstance(payload, dict) else {}
    status = payload.get("status")

    if mode == LEGACY:
        protocol_version = payload.get("protocol_version")
        if response.status_code == 200 and protocol_version and status == "healthy":
            return MinerUProtocol(mode=LEGACY, version=payload.get("version")), "", 200
        return (
            None,
            f"HTTP {response.status_code}, protocol_version={protocol_version!r}, status={status!r}",
            response.status_code,
        )

    if response.status_code == 200 and status in ("ok", "healthy") and payload.get("version"):
        return _protocol_from_health(payload), "", 200
    return None, f"HTTP {response.status_code}, status={status!r}", response.status_code


async def wait_for_mineru_ready(
    endpoint: str,
    timeout: float = HEALTH_TIMEOUT,
    *,
    token: str | None = None,
    api_mode: str = "auto",
) -> MinerUProtocol | None:
    """Check the endpoint and report which MinerU protocol it speaks.

    With ``token`` the hosted MinerU v4 batch API is probed instead and ``None``
    is returned. Otherwise the self-hosted health route is polled until it
    answers or ``timeout`` expires. ``api_mode`` forces ``"legacy"`` or ``"v1"``;
    ``"auto"`` tries the legacy route first and only probes ``/v1/health`` when
    the legacy route is absent, so a 3.x endpoint costs a single request.

    Raises:
        RuntimeError: If the endpoint does not report ready within ``timeout``
            seconds. The message includes every probed URL and its last error.
    """
    base = mineru_base_url(endpoint)
    if token:
        # An unused batch ID exercises the API without submitting a document.
        url = f"{base}/extract-results/batch/00000000-0000-0000-0000-000000000000"
        headers = {"Authorization": f"Bearer {token}"}
        deadline = time.monotonic() + timeout
        last_error = "no response"

        async with httpx.AsyncClient(timeout=HEALTH_REQUEST_TIMEOUT) as client:
            while time.monotonic() < deadline:
                try:
                    response = await client.get(url, headers=headers)
                    payload = response.json()
                except (httpx.HTTPError, ValueError) as exc:
                    last_error = str(exc) or exc.__class__.__name__
                else:
                    payload = payload if isinstance(payload, dict) else {}
                    code = payload.get("code")
                    if response.status_code == 200 and code in (0, -60012):
                        return None
                    last_error = f"unexpected response: HTTP {response.status_code}, code={code!r}"

                await asyncio.sleep(HEALTH_POLL_INTERVAL)

        raise RuntimeError(
            f"MinerU startup preflight failed for {url} after {timeout}s. "
            f"Last error: {last_error}. "
            "Start a compatible mineru-api service or correct pdf.mineru_endpoint."
        )

    urls = {LEGACY: f"{base}/health", V1: f"{base}/v1/health"}
    attempts: list[str] = []
    deadline = time.monotonic() + timeout

    async with httpx.AsyncClient(timeout=HEALTH_REQUEST_TIMEOUT) as client:
        while time.monotonic() < deadline:
            modes: list[str] = [api_mode] if api_mode != "auto" else [LEGACY]
            while modes:
                mode = modes.pop(0)
                protocol, error, status_code = await _probe(client, urls[mode], mode)
                if protocol is not None:
                    return protocol
                attempts = [f"{mode} {urls[mode]} ({error})"]
                # In auto mode a missing legacy route means the service may be 4.x.
                if api_mode == "auto" and mode == LEGACY and status_code in (404, 405):
                    modes.append(V1)

            await asyncio.sleep(HEALTH_POLL_INTERVAL)

    raise RuntimeError(
        f"MinerU startup preflight failed for {urls[LEGACY]} after {timeout}s. "
        f"Probes: {'; '.join(attempts)}. "
        "Start a compatible MinerU service or correct pdf.mineru_endpoint."
    )
