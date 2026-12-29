# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Network target validation helpers for server-side remote fetches."""

from __future__ import annotations

import asyncio
import ipaddress
import socket
import time
from collections.abc import Callable
from typing import Optional
from urllib.parse import urlparse

import httpcore
import httpx

from openviking.utils.code_hosting_utils import get_configured_code_hosting_domains
from openviking_cli.exceptions import PermissionDeniedError
from openviking_cli.utils.config import get_openviking_config
from openviking_cli.utils.config.parser_config import CodeHostingConfig

RequestValidator = Callable[[str], None]

_LOCAL_HOSTNAMES = {
    "localhost",
    "localhost.localdomain",
}
# Alibaba ECS and EC2 IPv6 IMDS are outside the link-local address ranges.
_METADATA_ADDRESSES = {
    ipaddress.ip_address("100.100.100.200"),
    ipaddress.ip_address("fd00:ec2::254"),
}
_DNS64_WELL_KNOWN_PREFIX = ipaddress.ip_network("64:ff9b::/96")


def _get_allowed_code_hosting_domains() -> set[str]:
    """Get allowed code hosting domains from config."""
    try:
        config = get_openviking_config()
        if hasattr(config, "code"):
            return get_configured_code_hosting_domains(config.code)
    except Exception:
        pass

    # Derive the fallback from the config object instead of maintaining a
    # second hard-coded allowlist in the network layer.
    return get_configured_code_hosting_domains(CodeHostingConfig())


def _is_allow_private_networks() -> bool:
    """Check if private networks are allowed by config."""
    try:
        config = get_openviking_config()
        return getattr(config, "allow_private_networks", False)
    except Exception:
        return False


def extract_remote_host(source: str) -> Optional[str]:
    """Extract the destination host from a remote resource source."""
    if source.startswith("git@"):
        rest = source[4:]
        # Find the colon separator, handling IPv6 addresses in brackets
        if "]:" in rest:
            # IPv6 address: git@[::1]:user/repo.git
            host_part = rest.split("]:", 1)[0] + "]"
        elif ":" in rest:
            # Regular hostname: git@github.com:user/repo.git
            host_part = rest.split(":", 1)[0]
        else:
            return None
        return host_part.strip().strip("[]")

    parsed = urlparse(source)
    if parsed.hostname is None:
        return None
    return parsed.hostname.strip().strip("[]")


def _normalize_host(host: str) -> str:
    return host.rstrip(".").lower()


def _resolve_host_addresses(host: str) -> set[str]:
    try:
        infos = socket.getaddrinfo(host, None, type=socket.SOCK_STREAM)
    except (socket.gaierror, UnicodeError, OSError):
        return set()

    addresses: set[str] = set()
    for family, _, _, _, sockaddr in infos:
        if family not in {socket.AF_INET, socket.AF_INET6}:
            continue
        addr = sockaddr[0]
        if "%" in addr:
            addr = addr.split("%", 1)[0]
        addresses.add(addr)
    return addresses


def _effective_address_for_policy(address: str) -> ipaddress.IPv4Address | ipaddress.IPv6Address:
    """Return the address that must satisfy the remote-target policy."""
    ip = ipaddress.ip_address(address)
    if not isinstance(ip, ipaddress.IPv6Address):
        return ip
    if ip.ipv4_mapped is not None:
        return ip.ipv4_mapped
    if ip in _DNS64_WELL_KNOWN_PREFIX:
        return ipaddress.IPv4Address(ip.packed[-4:])
    return ip


def resolve_public_remote_addresses(
    host: str, *, allow_private_networks: bool | None = None
) -> list[str]:
    """Resolve and validate every IP address for a remote destination host.

    Configured code hosts and allow_private_networks permit private networks,
    but never loopback, link-local, unspecified, multicast or metadata targets.

    An explicit boolean replaces the resource-fetch policy: True permits private
    and loopback addresses, False permits only public addresses. None retains the
    resource-fetch config and always rejects loopback addresses.
    """
    host = host.strip().strip("[]")
    if not host:
        raise PermissionDeniedError(
            "HTTP server only accepts remote resource URLs with a valid destination host."
        )

    normalized_host = _normalize_host(host)
    if allow_private_networks is not True and (
        normalized_host in _LOCAL_HOSTNAMES or normalized_host.endswith(".localhost")
    ):
        raise PermissionDeniedError(
            "HTTP server only accepts public remote resource targets; "
            "loopback, link-local, private, and otherwise non-public destinations are not allowed."
        )

    resolved_addresses = sorted(_resolve_host_addresses(host), key=lambda addr: (":" in addr, addr))
    if not resolved_addresses:
        raise PermissionDeniedError(
            "HTTP server only accepts public remote resource targets; "
            f"host '{host}' could not be resolved to a verifiable public address."
        )

    if allow_private_networks is None:
        allow_private = _is_allow_private_networks() or normalized_host in {
            _normalize_host(d) for d in _get_allowed_code_hosting_domains()
        }
    else:
        allow_private = allow_private_networks
    for address in resolved_addresses:
        ip = _effective_address_for_policy(address)
        if ip.is_loopback and allow_private_networks is True:
            continue
        if (
            ip.is_loopback
            or ip.is_link_local
            or ip.is_unspecified
            or ip.is_multicast
            or ip.is_reserved
            or ip in _METADATA_ADDRESSES
        ):
            raise PermissionDeniedError(
                "HTTP server rejects unsafe non-public address "
                f"'{address}' resolved from host '{host}'; "
                "code hosting domain lists and allow_private_networks cannot override this restriction."
            )

        if not allow_private and not ip.is_global:
            if allow_private_networks is not None:
                raise PermissionDeniedError(
                    "Remote host resolves to a non-public address; private networks are disabled."
                )
            raise PermissionDeniedError(
                "HTTP server only accepts public remote resource targets; "
                f"host '{host}' resolves to non-public address '{address}'. "
                "To allow this, add the domain to its code.<platform>_domains list "
                "or code.code_hosting_domains "
                "or set allow_private_networks=true in your ov.conf."
            )
    return resolved_addresses


def resolve_public_remote_target(
    source: str, *, allow_private_networks: bool | None = None
) -> set[str]:
    """Return validated addresses for a URL using the requested network policy."""
    host = extract_remote_host(source)
    return set(
        resolve_public_remote_addresses(host or "", allow_private_networks=allow_private_networks)
    )


def ensure_public_remote_target(source: str) -> None:
    """Reject unsafe destinations, including on configured code hosts."""
    host = extract_remote_host(source)
    if not host:
        raise PermissionDeniedError(
            "HTTP server only accepts remote resource URLs with a valid destination host."
        )
    resolve_public_remote_addresses(host)


class _PinnedPublicNetworkBackend(httpcore.AsyncNetworkBackend):
    """Resolve, validate, and connect to verified remote IPs in a single step."""

    def __init__(self, backend: httpcore.AsyncNetworkBackend) -> None:
        self._backend = backend

    async def connect_tcp(
        self,
        host: str,
        port: int,
        timeout: Optional[float] = None,
        local_address: Optional[str] = None,
        socket_options=None,
    ) -> httpcore.AsyncNetworkStream:
        addresses = await asyncio.to_thread(resolve_public_remote_addresses, host)
        deadline = None if timeout is None else time.monotonic() + timeout
        last_exc: Optional[Exception] = None
        for index, address in enumerate(addresses):
            remaining = None if deadline is None else max(0.0, deadline - time.monotonic())
            if remaining == 0.0 and index > 0:
                break
            attempt_timeout = None if remaining is None else remaining / (len(addresses) - index)
            try:
                return await self._backend.connect_tcp(
                    host=address,
                    port=port,
                    timeout=attempt_timeout,
                    local_address=local_address,
                    socket_options=socket_options,
                )
            except (httpcore.ConnectError, httpcore.ConnectTimeout) as exc:
                last_exc = exc
        assert last_exc is not None
        raise last_exc

    async def connect_unix_socket(
        self,
        path: str,
        timeout: Optional[float] = None,
        socket_options=None,
    ) -> httpcore.AsyncNetworkStream:
        raise PermissionDeniedError(
            "HTTP server rejects Unix domain sockets for remote resource targets."
        )

    async def sleep(self, seconds: float) -> None:
        await self._backend.sleep(seconds)


class PinnedPublicHTTPTransport(httpx.AsyncHTTPTransport):
    """httpx transport that validates and pins DNS at TCP connect time."""

    def __init__(self) -> None:
        super().__init__(trust_env=False)
        self._pool._network_backend = _PinnedPublicNetworkBackend(self._pool._network_backend)


def build_httpx_request_validation_hooks(
    request_validator: Optional[RequestValidator],
) -> Optional[dict[str, list[Callable]]]:
    """Build httpx request hooks that validate every outbound request URL."""
    if request_validator is None:
        return None

    async def _validate_request(request) -> None:
        await asyncio.to_thread(request_validator, str(request.url))

    return {"request": [_validate_request]}
