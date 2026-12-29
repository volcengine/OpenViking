# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""MCP HTTP transport with destination validation and DNS pinning."""

import asyncio

import httpx2

from openviking.utils.network_guard import resolve_public_remote_target
from openviking_cli.exceptions import PermissionDeniedError


class MCPTransport(httpx2.AsyncHTTPTransport):
    def __init__(self, url: str, allow_private_networks: bool) -> None:
        super().__init__(trust_env=False)
        self._endpoint = httpx2.URL(url)
        self._allow_private_networks = allow_private_networks

    async def handle_async_request(self, request: httpx2.Request) -> httpx2.Response:
        # Keep one origin per pool, including the original TLS certificate identity.
        if (request.url.scheme, request.url.host, request.url.port) != (
            self._endpoint.scheme,
            self._endpoint.host,
            self._endpoint.port,
        ):
            raise PermissionDeniedError("MCP requests must use the registered endpoint origin")
        try:
            addresses = await asyncio.to_thread(
                resolve_public_remote_target,
                str(request.url),
                allow_private_networks=self._allow_private_networks,
            )
        except PermissionDeniedError as exc:
            raise PermissionDeniedError(
                f"MCP destination blocked: {exc.message} "
                f"(live_context.mcp_allow_private_networks="
                f"{str(self._allow_private_networks).lower()})"
            ) from None
        headers = request.headers.copy()
        headers["Host"] = request.url.netloc.decode("ascii")
        # Only TCP connection failures are safe to try on another validated address.
        for index, address in enumerate(sorted(addresses)):
            pinned = httpx2.Request(
                request.method,
                request.url.copy_with(host=address),
                headers=headers,
                stream=request.stream,
                extensions={**request.extensions, "sni_hostname": request.url.host},
            )
            try:
                return await super().handle_async_request(pinned)
            except (httpx2.ConnectError, httpx2.ConnectTimeout):
                if index == len(addresses) - 1:
                    raise
        raise PermissionDeniedError("MCP endpoint has no validated addresses")
