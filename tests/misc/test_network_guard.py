# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Tests for network_guard SSRF protection utilities."""

from __future__ import annotations

import urllib.request
from email.message import Message
from io import BytesIO
from types import SimpleNamespace
from unittest.mock import patch
from urllib.response import addinfourl

import httpcore
import httpx
import pytest

from openviking.parse.network import (
    ParserNetworkContext,
    ParserNetworkOperation,
    create_parser_httpx_client,
    open_parser_url,
    register_parser_network_adapter,
    reset_parser_network_adapter,
)
from openviking.utils.network_guard import (
    build_httpx_request_validation_hooks,
    ensure_public_remote_target,
    extract_remote_host,
)
from openviking_cli.exceptions import PermissionDeniedError


class TestExtractRemoteHost:
    """Verify host extraction from URLs and git SSH addresses."""

    def test_extracts_valid_and_invalid_hosts(self) -> None:
        for source, expected in (
            ("https://example.com/repo.git", "example.com"),
            ("http://example.com:8080/path", "example.com"),
            ("ftp://files.example.org/data.zip", "files.example.org"),
            ("git@github.com:user/repo.git", "github.com"),
            ("git@[::1]:user/repo.git", "::1"),
            ("http://[::1]:8080/path", "::1"),
            ("git@github.com", None),
            ("/just/a/path", None),
            ("", None),
        ):
            assert extract_remote_host(source) == expected


class TestEnsurePublicRemoteTarget:
    """End-to-end SSRF protection tests."""

    def test_rejects_invalid_and_localhost_targets(self) -> None:
        for source in ("", "/etc/passwd", "git@github.com"):
            with pytest.raises(PermissionDeniedError, match="valid destination host"):
                ensure_public_remote_target(source)
        for source in (
            "http://localhost/path",
            "http://localhost.localdomain/path",
            "http://LOCALHOST/path",
            "http://sub.localhost/path",
            "http://localhost./path",
        ):
            with pytest.raises(PermissionDeniedError, match="non-public"):
                ensure_public_remote_target(source)

    @patch("openviking.utils.network_guard.socket.getaddrinfo")
    def test_rejects_ipv6_scope_and_non_inet_dns_results(self, mock_getaddrinfo) -> None:
        import socket

        mock_getaddrinfo.return_value = [
            (socket.AF_INET6, socket.SOCK_STREAM, 0, "", ("fe80::1%eth0", 0, 0, 0)),
        ]
        with pytest.raises(PermissionDeniedError, match="non-public address"):
            ensure_public_remote_target("https://link-local.example.com/path")

        mock_getaddrinfo.return_value = [(999, 1, 0, "", ("1.2.3.4", 0))]
        with pytest.raises(PermissionDeniedError, match="could not be resolved"):
            ensure_public_remote_target("https://unknown-af.example.com/path")

    @pytest.mark.parametrize(
        ("host", "address", "allow_private"),
        [
            ("git.example.com", "127.0.0.1", False),
            ("git.example.com", "169.254.169.254", False),
            ("other.example.com", "169.254.169.254", True),
            ("git.example.com", "100.100.100.200", False),
            ("other.example.com", "fd00:ec2::254", True),
            ("other.example.com", "10.0.0.1", False),
        ],
    )
    def test_rejects_non_public_resolved_addresses(self, monkeypatch, host, address, allow_private):
        monkeypatch.setattr(
            "openviking.utils.network_guard._resolve_host_addresses", lambda _host: {address}
        )
        monkeypatch.setattr(
            "openviking.utils.network_guard._get_allowed_code_hosting_domains",
            lambda: {"git.example.com"},
        )
        monkeypatch.setattr(
            "openviking.utils.network_guard._is_allow_private_networks", lambda: allow_private
        )
        with pytest.raises(PermissionDeniedError, match="non-public address"):
            ensure_public_remote_target(f"https://{host}/repo")

    @patch("openviking.utils.network_guard._resolve_host_addresses")
    def test_rejects_mixed_and_empty_dns_results(self, mock_resolve) -> None:
        mock_resolve.return_value = {"8.8.8.8", "127.0.0.1"}
        with pytest.raises(PermissionDeniedError, match="non-public address"):
            ensure_public_remote_target("http://rebinding.attacker.com/path")
        mock_resolve.return_value = set()
        with pytest.raises(PermissionDeniedError, match="could not be resolved"):
            ensure_public_remote_target("https://github.com/org/repo")

    @patch("openviking.utils.network_guard._resolve_host_addresses")
    def test_allows_public_and_opt_in_targets(self, mock_resolve) -> None:
        for source, addrs in (
            ("https://github.com/repo.git", {"151.101.1.67"}),
            ("https://bytedance.larkoffice.com/wiki/token", {"64:ff9b::8bb1:f8e2"}),
            ("git@github.com:user/repo.git", {"140.82.121.4"}),
            ("git@ssh.dev.azure.com:v3/org/project/repo", {"10.0.0.1"}),
        ):
            mock_resolve.return_value = addrs
            ensure_public_remote_target(source)
        mock_resolve.return_value = {"8.8.8.8", "10.0.0.1"}
        with patch("openviking.utils.network_guard._is_allow_private_networks", return_value=True):
            ensure_public_remote_target("http://internal.example.com/path")

    @pytest.mark.parametrize(
        ("address", "allow_private"),
        [
            ("64:ff9b::7f00:1", True),
            ("64:ff9b::a00:1", False),
            ("64:ff9b::a9fe:a9fe", True),
        ],
    )
    def test_rejects_unsafe_ipv4_embedded_in_dns64_well_known_prefix(
        self, monkeypatch, address, allow_private
    ) -> None:
        monkeypatch.setattr(
            "openviking.utils.network_guard._resolve_host_addresses", lambda _host: {address}
        )
        monkeypatch.setattr(
            "openviking.utils.network_guard._is_allow_private_networks", lambda: allow_private
        )
        with pytest.raises(PermissionDeniedError, match="non-public address"):
            ensure_public_remote_target("https://bytedance.larkoffice.com/wiki/token")


# ── build_httpx_request_validation_hooks ─────────────────────────────────────


class TestBuildHttpxRequestValidationHooks:
    """Verify optional validation and enforcement during parser downloads."""

    def test_returns_none_when_no_validator(self) -> None:
        assert build_httpx_request_validation_hooks(None) is None

    @pytest.mark.asyncio
    async def test_parser_adapter_preserves_redirect_validation(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        source = "https://example.com/document.txt"
        private_target = "http://127.0.0.1/admin"
        downloaded = []

        def validate(url):
            if url == private_target:
                raise PermissionDeniedError("blocked")

        async def download(request):
            downloaded.append(str(request.url))
            return httpx.Response(302, headers={"Location": private_target})

        class ArchiveResponse(urllib.request.HTTPSHandler):
            def https_open(self, request):
                downloaded.append(request.full_url)
                headers = Message()
                headers["Location"] = private_target
                response = addinfourl(BytesIO(), headers, request.full_url, 302)
                response.msg = "Found"
                return response

        register_parser_network_adapter(
            SimpleNamespace(
                supports=lambda context: True,
                create_httpx_transport=lambda context: httpx.MockTransport(download),
                create_urllib_opener=lambda context: urllib.request.build_opener(ArchiveResponse()),
            )
        )
        try:
            async with create_parser_httpx_client(
                ParserNetworkContext(ParserNetworkOperation.HTTP_RESOURCE, source),
                follow_redirects=True,
                request_validator=validate,
            ) as client:
                with pytest.raises(PermissionDeniedError, match="blocked"):
                    await client.get(source)
            with pytest.raises(PermissionDeniedError, match="blocked"):
                open_parser_url(
                    ParserNetworkContext(ParserNetworkOperation.GIT_ARCHIVE, source),
                    source,
                    request_validator=validate,
                )
        finally:
            reset_parser_network_adapter()

        assert downloaded == [source, source]

        # Without an external adapter, default validation pins DNS at connect time
        # (including HTTPS TLS SNI preservation and multi-IP timeout fallback).
        resolved_hosts: list[str] = []
        connected: list[tuple[str, int, float | None]] = []
        tls_hosts: list[str] = []
        sent: list[bytes] = []
        dns_answers = iter([{"93.184.216.34", "93.184.216.35"}, {"169.254.169.254"}])
        redirect_resp = (
            b"HTTP/1.1 302 Found\r\n"
            b"Location: https://rebind-hop.example.com/latest/meta-data/\r\n"
            b"Content-Length: 0\r\nConnection: close\r\n\r\n"
        )

        class _MemStream(httpcore.AsyncNetworkStream):
            def __init__(self, data: bytes) -> None:
                self._buf = bytearray(data)

            async def start_tls(self, ssl_context, server_hostname=None, timeout=None):
                tls_hosts.append(server_hostname)
                return self

            async def read(self, max_bytes: int, timeout=None) -> bytes:
                chunk, self._buf = bytes(self._buf[:max_bytes]), self._buf[max_bytes:]
                return chunk

            async def write(self, buffer: bytes, timeout=None) -> None:
                sent.append(buffer)

            async def aclose(self) -> None:
                self._buf.clear()

        class _FakeBackend(httpcore.AsyncNetworkBackend):
            async def connect_tcp(
                self, host: str, port: int, timeout=None, **_kw
            ) -> httpcore.AsyncNetworkStream:
                connected.append((host, port, timeout))
                if host == "93.184.216.34":
                    raise httpcore.ConnectTimeout("first IP blackholed")
                return _MemStream(redirect_resp)

        monkeypatch.setattr(
            "openviking.utils.network_guard._resolve_host_addresses",
            lambda host: (resolved_hosts.append(host), next(dns_answers))[1],
        )
        async with create_parser_httpx_client(
            ParserNetworkContext(
                ParserNetworkOperation.HTTP_RESOURCE, "https://rebind.example.com/start"
            ),
            timeout=2.0,
            follow_redirects=True,
            request_validator=ensure_public_remote_target,
        ) as client:
            client._transport._pool._network_backend._backend = _FakeBackend()
            with pytest.raises(PermissionDeniedError, match="169.254.169.254"):
                await client.get("https://rebind.example.com/start")

        assert resolved_hosts == ["rebind.example.com", "rebind-hop.example.com"]
        assert [(h, p) for h, p, _ in connected] == [("93.184.216.34", 443), ("93.184.216.35", 443)]
        assert connected[0][2] == pytest.approx(1.0, abs=0.2)
        assert tls_hosts == ["rebind.example.com"]
        assert b"Host: rebind.example.com\r\n" in b"".join(sent)
