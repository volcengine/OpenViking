# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Scrapy downloader middlewares for the recursive web crawler."""

import ipaddress
from collections.abc import Mapping
from urllib.parse import urlparse
from urllib.request import proxy_bypass_environment

from scrapy.exceptions import IgnoreRequest
from twisted.internet import threads
from twisted.internet.address import IPv4Address, IPv6Address
from twisted.internet.interfaces import IHostnameResolver, IHostResolution
from zope.interface import implementer

from openviking.utils.network_guard import resolve_public_remote_addresses

_PARSER_PROXY_MANAGED = "_openviking_parser_proxy_managed"


class RequestValidatorMiddleware:
    """Pre-flight SSRF guard: validate every outbound URL, including redirects/retries."""

    def process_request(self, request, spider):
        validator = getattr(spider.config, "request_validator", None)
        if validator is None:
            return None
        try:
            validator(request.url)
        except Exception as exc:
            raise IgnoreRequest(f"Blocked by request_validator: {exc}") from exc
        return None


def _proxy_value(environment: Mapping[str, str], scheme: str) -> str | None:
    return environment.get(f"{scheme}_proxy") or environment.get(f"{scheme.upper()}_PROXY")


def _bypasses_proxy(environment: Mapping[str, str], host: str, port: int | None) -> bool:
    no_proxy = _proxy_value(environment, "no")
    if not no_proxy:
        return False
    host_with_port = f"{host}:{port}" if port is not None else host
    if proxy_bypass_environment(host_with_port, {"no": no_proxy}):
        return True
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        return False
    for value in no_proxy.split(","):
        try:
            if address in ipaddress.ip_network(value.strip(), strict=False):
                return True
        except ValueError:
            continue
    return False


class ParserNetworkProxyMiddleware:
    """Apply the parser adapter's child-only proxy policy to each Scrapy request."""

    def process_request(self, request, spider):
        # Scrapy copies request.meta when following redirects.  Keep a marker
        # for requests whose proxy was selected here so a redirect can choose
        # the proxy for its *new* scheme instead of reusing the old one.  A
        # caller-supplied proxy remains authoritative and is never rewritten.
        managed = bool(request.meta.get(_PARSER_PROXY_MANAGED))
        if "proxy" in request.meta and not managed:
            return None
        environment = getattr(spider, "network_env", None) or {}
        parsed = urlparse(request.url)
        if parsed.scheme not in {"http", "https"} or not parsed.hostname:
            return None
        if not any(_proxy_value(environment, scheme) for scheme in ("http", "https", "all")):
            # When SSRF validation is active without an adapter proxy, opt out
            # of Scrapy's HttpProxyMiddleware env proxy lookup (mirrors httpx trust_env=False).
            if getattr(spider.config, "request_validator", None) is not None:
                request.meta["proxy"] = None
            return None
        request.meta[_PARSER_PROXY_MANAGED] = True
        if _bypasses_proxy(environment, parsed.hostname, parsed.port):
            # ``HttpProxyMiddleware`` runs later and otherwise sees the child
            # proxy environment and installs a proxy again (notably for CIDR
            # NO_PROXY entries).  A None proxy is its documented opt-out.
            request.meta["proxy"] = None
            return None
        proxy = _proxy_value(environment, parsed.scheme) or _proxy_value(environment, "all")
        request.meta["proxy"] = proxy
        return None


@implementer(IHostnameResolver)
class PinnedPublicTwistedResolver:
    """Twisted name resolver that validates and pins remote IPs on every lookup."""

    def __init__(self, reactor, allowed_proxy_hosts: frozenset[str] = frozenset()) -> None:
        self.reactor = reactor
        self.original_name_resolver = reactor.nameResolver
        self.allowed_proxy_hosts = allowed_proxy_hosts

    @classmethod
    def from_crawler(cls, crawler, reactor):
        hosts = crawler.settings.getlist("OPENVIKING_ALLOWED_PROXY_HOSTS", [])
        return cls(reactor, frozenset(h.rstrip(".").lower() for h in hosts if h))

    def install_on_reactor(self) -> None:
        self.original_name_resolver = self.reactor.installNameResolver(self)

    def resolveHostName(
        self,
        resolutionReceiver,
        hostName: str | bytes,
        portNumber: int = 0,
        addressTypes=None,
        transportSemantics: str = "TCP",
    ):
        host_text = hostName.decode("ascii") if isinstance(hostName, bytes) else hostName
        if host_text.strip().strip("[]").rstrip(".").lower() in self.allowed_proxy_hosts:
            return self.original_name_resolver.resolveHostName(
                resolutionReceiver, hostName, portNumber, addressTypes, transportSemantics
            )

        cancelled = False

        @implementer(IHostResolution)
        class _Resolution:
            name = host_text

            def cancel(self) -> None:
                nonlocal cancelled
                cancelled = True

        resolution = _Resolution()
        resolutionReceiver.resolutionBegan(resolution)
        allowed_types = tuple(addressTypes) if addressTypes else (IPv4Address, IPv6Address)

        def _deliver(addresses: list[str]) -> None:
            if cancelled:
                return
            for addr in addresses:
                address = (
                    IPv6Address(transportSemantics, addr, portNumber)
                    if ":" in addr
                    else IPv4Address(transportSemantics, addr, portNumber)
                )
                if isinstance(address, allowed_types):
                    resolutionReceiver.addressResolved(address)

        d = threads.deferToThreadPool(
            self.reactor,
            self.reactor.getThreadPool(),
            resolve_public_remote_addresses,
            host_text,
        )
        d.addCallbacks(_deliver, lambda _failure: None)
        d.addBoth(lambda _ignored: resolutionReceiver.resolutionComplete())
        return resolution
